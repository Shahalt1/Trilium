/**
 * The MCP tools that let an external assistant put images, PDFs and other files into notes.
 *
 * They are separate from the registries in core because they are asynchronous, and because they
 * serve only the `/mcp` endpoint: the agents of the built-in chat have no shell to upload from.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isToolErrorResult } from "@triliumnext/commons";
import { cls } from "@triliumnext/core";
import { readCappedResponse } from "@triliumnext/core/src/services/request.js";
import { z } from "zod";

import { safeFetch } from "../safe_fetch.js";
import { getTargetError, MAX_FILE_BYTES, storeFile } from "./file_storage.js";
import { issueUploadTicket } from "./upload_tickets.js";

const DOWNLOAD_TIMEOUT_MS = 60_000;

const RESULT_DESCRIPTION = "An image becomes an attachment of the note; any other file, such as a PDF, becomes a child note. "
    + "The result's `embed` is HTML that shows the file: put it on a line of its own in the Markdown of the text note.";

const annotations = { readOnlyHint: false, destructiveHint: false };

/** @param baseUrl the origin at which the client reached this server, without a trailing slash. */
export function registerFileTools(server: McpServer, baseUrl: string) {
    server.registerTool("add_file_from_url", {
        description: `Download a file from a public http(s) URL, such as the PDF of a paper or a figure, and add it to a note. ${RESULT_DESCRIPTION}`,
        inputSchema: {
            noteId: z.string().describe("The ID of the note that receives the file"),
            url: z.string().describe("The direct URL of the file, not of a web page about it"),
            fileName: z.string().optional().describe("A name with its extension, e.g. 'attention.pdf'. Taken from the URL by default.")
        },
        annotations: { ...annotations, openWorldHint: true }
    }, async ({ noteId, url, fileName }) => toCallResult(await addFileFromUrl(noteId, url, fileName)));

    server.registerTool("request_file_upload", {
        description: "Get a single-use upload address, valid for 10 minutes, to add a file from your own computer to a note. "
            + "Then run the returned command in a shell, with the path of the file filled in; it prints the result. "
            + RESULT_DESCRIPTION,
        inputSchema: {
            noteId: z.string().describe("The ID of the note that receives the file"),
            fileName: z.string().describe("The name of the file with its extension, e.g. 'figure-1.png'")
        },
        annotations: { ...annotations, openWorldHint: false }
    }, ({ noteId, fileName }) => toCallResult(requestFileUpload(noteId, fileName, baseUrl)));
}

export async function addFileFromUrl(noteId: string, url: string, fileName?: string) {
    // Checked before the download, so that a wrong note ID costs no request.
    const targetError = cls.init(() => getTargetError(noteId));
    if (targetError) {
        return { error: targetError };
    }

    try {
        const response = await readCappedResponse(
            await safeFetch(url, {}, { timeoutMs: DOWNLOAD_TIMEOUT_MS }), MAX_FILE_BYTES);
        if (!response.ok) {
            return { error: `The server answered HTTP ${response.status}` };
        }
        if (response.contentType === "text/html") {
            return { error: "The URL is a web page, not a file. Use the direct URL of the file." };
        }
        return await storeFile(noteId, {
            fileName: cleanFileName(fileName) ?? fileNameFromUrl(url, response.contentType),
            bytes: response.bytes,
            contentType: response.contentType
        });
    } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
    }
}

export function requestFileUpload(noteId: string, fileName: string, baseUrl: string) {
    const targetError = cls.init(() => getTargetError(noteId));
    if (targetError) {
        return { error: targetError };
    }
    const name = cleanFileName(fileName);
    if (!name) {
        return { error: "fileName is empty" };
    }

    const uploadUrl = `${baseUrl}/mcp/upload/${issueUploadTicket({ noteId, fileName: name })}`;
    return {
        uploadUrl,
        command: `curl -sS -H 'Content-Type: application/octet-stream' --data-binary '@PATH_TO_FILE' '${uploadUrl}'`
    };
}

/** The last segment of a name or path, or `undefined` when nothing is left. */
function cleanFileName(name: string | undefined) {
    return name?.split(/[\\/]/).pop()?.trim().slice(0, 200) || undefined;
}

function fileNameFromUrl(url: string, contentType: string) {
    const segment = new URL(url).pathname.split("/").pop() ?? "";
    let name = segment;
    try {
        name = decodeURIComponent(segment);
    } catch {
        // A stray `%` in the address; the segment is usable as it is.
    }
    name = cleanFileName(name) ?? "file";
    // An address such as arxiv.org/pdf/1706.03762 ends in something that only looks like an extension.
    return contentType === "application/pdf" && !/\.pdf$/i.test(name) ? `${name}.pdf` : name;
}

function toCallResult(result: object): CallToolResult {
    const content: CallToolResult["content"] = [{ type: "text", text: JSON.stringify(result) }];
    return isToolErrorResult(result) ? { content, isError: true } : { content };
}
