/**
 * Stores a file that an external assistant sends, for the file tools of the MCP server
 * (`file_tools.ts`) and the upload route behind them (`routes/mcp.ts`).
 */

import { cls, imageService, note_service as noteService } from "@triliumnext/core";
import { storePictureBytes } from "@triliumnext/core/src/services/image_download.js";
import { inspectImage, UNKNOWN_FORMAT } from "@triliumnext/core/src/services/image_inspect.js";
import mimeService from "@triliumnext/core/src/services/import/mime.js";
import { getLlmNote } from "@triliumnext/core/src/services/llm/tools/helpers.js";

import config from "../config.js";
import sql from "../sql.js";

/** The largest file an assistant can store: a paper or a figure fits, a feature film does not. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

const GENERIC_MIME = "application/octet-stream";

export interface IncomingFile {
    fileName: string;
    bytes: Uint8Array;
    /** The media type its source stated, used only where the name does not tell. */
    contentType?: string;
}

export type StoredFile =
    | { success: true; kind: "image"; attachmentId: string; mime: string; embed: string }
    | { success: true; kind: "file"; noteId: string; title: string; mime: string; embed: string };

/** Why a note cannot receive a file, or `null` when it can. */
export function getTargetError(noteId: string): string | null {
    if (config.General.readOnly) {
        return "The database is read-only";
    }
    const note = getLlmNote(noteId);
    if (!note) {
        return "Note not found";
    }
    if (note.isProtected) {
        return "Files cannot be added to a protected note";
    }
    return null;
}

/**
 * Keeps an image as an attachment of the note and any other file as a child note. The result's
 * `embed` is the HTML that shows it, to be placed in the content of a text note.
 */
export async function storeFile(noteId: string, file: IncomingFile): Promise<StoredFile | { error: string }> {
    // Checked again on arrival, since the note can change between the request for an upload and the upload.
    const targetError = getTargetError(noteId);
    if (targetError) {
        return { error: targetError };
    }
    if (file.bytes.length === 0) {
        return { error: "The file is empty" };
    }

    const image = inspectImage(file.bytes);
    const statedMime = mimeService.getMime(file.fileName) || file.contentType || GENERIC_MIME;
    if (image.format === UNKNOWN_FORMAT && statedMime.startsWith("image/")) {
        return { error: "The file is not an image that Trilium can show" };
    }

    return image.format === UNKNOWN_FORMAT
        ? storeAsChildNote(noteId, file, statedMime)
        : await storeAsImage(noteId, file, image.mime);
}

async function storeAsImage(noteId: string, file: IncomingFile, mime: string): Promise<StoredFile | { error: string }> {
    const title = file.fileName.replace(/\.[^.]*$/, "") || "image";
    const picture = inTransaction(() => storePictureBytes(noteId, file.bytes, { role: "image", title, shrink: false }));
    if (!picture) {
        return { error: "The image could not be stored" };
    }
    // The bytes are written after `storePictureBytes()` returns.
    await imageService.awaitImageWrite(picture.attachmentId);

    return {
        success: true,
        kind: "image",
        attachmentId: picture.attachmentId,
        mime,
        embed: `<figure class="image"><img src="${picture.url}"></figure>`
    };
}

function storeAsChildNote(parentNoteId: string, file: IncomingFile, mime: string): StoredFile {
    const note = inTransaction(() => {
        const { note } = noteService.createNewNote({
            parentNoteId,
            title: file.fileName,
            type: "file",
            mime,
            content: file.bytes
        });
        note.addLabel("originalFileName", file.fileName);
        return note;
    });

    return {
        success: true,
        kind: "file",
        noteId: note.noteId,
        title: note.title,
        mime,
        embed: `<figure class="include-note" data-note-id="${note.noteId}" data-box-size="resizable"></figure>`
    };
}

function inTransaction<T>(write: () => T): T {
    return cls.init(() => {
        cls.set("componentId", "mcp");
        return sql.transactional(write);
    });
}
