import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { keyHash } from "../auth/users.ts";
import type { BotAttachment, BotMessage } from "./types.ts";

/**
 * Workspace the agent uses for a bot request: a linked pi user gets their own
 * workspace (`user-<hash>` beside the bot's). `directoryHash` is the user's
 * own key hash when known (same rule as the API and the Open WebUI bridge);
 * otherwise the deterministic bot-derived fallback. Unmapped users fall back
 * to the bot's workspace.
 */
export function workspaceForLinkedUser(
  botWorkspaceRoot: string,
  linkedUser: string | undefined,
  directoryHash?: string | null,
): string {
  if (!linkedUser) return botWorkspaceRoot;
  return join(dirname(botWorkspaceRoot), `user-${directoryHash || keyHash(`bot:${linkedUser}`)}`);
}

/** Longest edge of the image sent to the model; bigger images are downscaled. */
export const MAX_IMAGE_EDGE = 1_024;
/** Keep at most this many images per message so one upload can't flood the prompt. */
export const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const JPEG_QUALITY = 80;

export interface InlineImage {
  /** Relative path inside the agent workspace, e.g. `bot-images/discord/d1/<id>.jpg`. */
  path: string;
  mimeType: string;
  /** Base64 of the compressed image to inline into the prompt. */
  data: string;
}

function isImageMime(mimeType: string): boolean {
  return mimeType.startsWith("image/");
}

/**
 * Downloads and compresses one image attachment, stores it in the agent
 * workspace so the agent can look at it later, and returns the inline copy.
 * Returns null when the attachment cannot be fetched or decoded as an image.
 */
export async function storeImage(options: {
  attachment: BotAttachment;
  /** Agent workspace root the agent can read from. */
  workspaceRoot: string;
  /** Subdirectory grouping this chat's images. */
  chatId: string;
  /** File stem derived from the platform message id. */
  name: string;
  index: number;
}): Promise<InlineImage | null> {
  const { attachment, workspaceRoot, chatId, name, index } = options;
  const mimeType = attachment.mimeType ?? "application/octet-stream";
  if (!isImageMime(mimeType)) return null;

  const source = await fetchAttachment(attachment);
  if (!source) return null;
  try {
    const compressed = await new Bun.Image(source)
      .resize(MAX_IMAGE_EDGE, MAX_IMAGE_EDGE, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: JPEG_QUALITY })
      .bytes();
    const relative = join("bot-images", chatId.replace(/[^A-Za-z0-9_-]/g, "_"), `${name}-${index}.jpg`);
    const target = join(workspaceRoot, relative);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, compressed);
    return { path: relative, mimeType: "image/jpeg", data: Buffer.from(compressed).toString("base64") };
  } catch {
    return null;
  }
}

async function fetchAttachment(attachment: BotAttachment): Promise<Uint8Array | null> {
  if (typeof attachment.text === "string") {
    const bytes = new TextEncoder().encode(attachment.text);
    return bytes.byteLength <= MAX_SOURCE_BYTES ? bytes : null;
  }
  if (typeof attachment.base64 === "string") {
    try {
      const bytes = Uint8Array.from(atob(attachment.base64), (char) => char.charCodeAt(0));
      return bytes.byteLength <= MAX_SOURCE_BYTES ? bytes : null;
    } catch {
      return null;
    }
  }
  if (!attachment.url) return null;
  const response = await fetch(attachment.url).catch(() => null);
  if (!response?.ok) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  return bytes.byteLength <= MAX_SOURCE_BYTES ? bytes : null;
}

/** Non-image attachments kept per message, and the byte budgets that bound one upload. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 8;
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENT_TOTAL_BYTES = 25 * 1024 * 1024;

/** Workspace-relative path a stored attachment lives at; deterministic so lookups need no index. */
export function attachmentPath(chatId: string, messageId: string, index: number, filename: string): string {
  const safeName = filename.replace(/[^A-Za-z0-9._-]/g, "_").slice(-80) || "file";
  return join("bot-files", chatId.replace(/[^A-Za-z0-9_-]/g, "_"), `${messageId.replace(/[^A-Za-z0-9_-]/g, "_")}-${index}-${safeName}`);
}

/** True when the attachment was already saved to the workspace on an earlier turn. */
export function storedAttachmentExists(
  workspaceRoot: string,
  chatId: string,
  messageId: string,
  index: number,
  filename: string,
): boolean {
  return existsSync(join(workspaceRoot, attachmentPath(chatId, messageId, index, filename)));
}

/**
 * Saves every non-image attachment of a message into the agent workspace before
 * the platform's signed URL expires (Discord CDN links die in ~24h, so a later
 * `bot_history` re-fetch would 404). Images are handled by `storeMessageImages`.
 */
export async function storeMessageFiles(options: {
  message: BotMessage;
  workspaceRoot: string;
}): Promise<{ path: string; filename: string }[]> {
  const { message, workspaceRoot } = options;
  const files: { path: string; filename: string }[] = [];
  let total = 0;
  const attachments = (message.attachments ?? [])
    .filter((attachment) => !isImageMime(attachment.mimeType ?? ""))
    .slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
  for (const [index, attachment] of attachments.entries()) {
    const relative = attachmentPath(message.chatId, message.id, index, attachment.filename);
    const target = join(workspaceRoot, relative);
    if (existsSync(target)) {
      files.push({ path: relative, filename: attachment.filename });
      continue;
    }
    const bytes = await fetchAttachment(attachment).catch(() => null);
    if (!bytes || bytes.byteLength > MAX_ATTACHMENT_BYTES) continue;
    if (total + bytes.byteLength > MAX_ATTACHMENT_TOTAL_BYTES) break;
    total += bytes.byteLength;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
    files.push({ path: relative, filename: attachment.filename });
  }
  return files;
}

/** True when a message carries at least one image attachment. */
export function hasImages(message: BotMessage): boolean {
  return (message.attachments ?? []).some((attachment) => isImageMime(attachment.mimeType ?? ""));
}

/**
 * Stores every image in a message (capped per message) and returns the inline
 * copies for the prompt, in attachment order.
 */
export async function storeMessageImages(options: {
  message: BotMessage;
  workspaceRoot: string;
}): Promise<InlineImage[]> {
  const { message, workspaceRoot } = options;
  const attachments = (message.attachments ?? [])
    .filter((attachment) => isImageMime(attachment.mimeType ?? ""))
    .slice(0, MAX_IMAGES_PER_MESSAGE);
  const images: InlineImage[] = [];
  for (const [index, attachment] of attachments.entries()) {
    const image = await storeImage({
      attachment,
      workspaceRoot,
      chatId: message.chatId,
      name: message.id.replace(/[^A-Za-z0-9_-]/g, "_"),
      index,
    }).catch(() => null);
    if (image) images.push(image);
  }
  return images;
}
