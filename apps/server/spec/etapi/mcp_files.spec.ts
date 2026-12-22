import { becca, cls, options } from "@triliumnext/core";
import type { Application } from "express";
import supertest from "supertest";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const safeFetch = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/safe_fetch.js", async (importOriginal) => ({
    ...await importOriginal<typeof import("../../src/services/safe_fetch.js")>(),
    safeFetch
}));

import config from "../../src/services/config.js";
import { createNote, login } from "./utils.js";

const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64"
);
const PDF = Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\nnot a complete document", "latin1");

let app: Application;
let token: string;
let noteId: string;

describe("MCP file tools", () => {
    beforeAll(async () => {
        config.General.noAuthentication = false;
        const buildApp = (await import("../../src/app.js")).default;
        app = await buildApp();
        token = await login(app);
        setMcpEnabled(true);
        noteId = await createNote(app, token);
    });

    afterEach(() => {
        vi.useRealTimers();
        safeFetch.mockReset();
        setMcpEnabled(true);
    });

    it("keeps an uploaded image as an attachment, with its bytes intact, and accepts the address once", async () => {
        const path = await requestUpload("figure 1.png");

        const { body } = await upload(path, PNG).expect(201);

        expect(body).toMatchObject({ success: true, kind: "image", mime: "image/png" });
        expect(body.embed).toBe(
            `<figure class="image"><img src="api/attachments/${body.attachmentId}/image/figure%201.png"></figure>`);
        const attachment = becca.getAttachmentOrThrow(body.attachmentId);
        expect(attachment.ownerId).toBe(noteId);
        expect(PNG.equals(attachment.getContent() as Buffer)).toBe(true);

        await upload(path, PNG).expect(401);
    });

    it("keeps an uploaded PDF as a child note, with its bytes intact and only the last part of its path as name", async () => {
        const { body } = await upload(await requestUpload("../papers/attention.pdf"), PDF).expect(201);

        expect(body).toMatchObject({ kind: "file", title: "attention.pdf", mime: "application/pdf" });
        expect(body.embed).toContain(`data-note-id="${body.noteId}"`);
        const note = becca.getNoteOrThrow(body.noteId);
        expect(note.type).toBe("file");
        expect(note.getParentNotes().map((parent) => parent.noteId)).toEqual([ noteId ]);
        expect(note.getLabelValue("originalFileName")).toBe("attention.pdf");
        expect(PDF.equals(note.getContent() as Buffer)).toBe(true);
    });

    it("refuses uploads without a valid address, body or image, or while MCP is disabled", async () => {
        await upload("/mcp/upload/unknown", PNG).expect(401);
        await upload(await requestUpload("empty.pdf"), Buffer.alloc(0)).expect((res) => {
            expect(res.status).toBeGreaterThanOrEqual(400);
        });
        await supertest(app).post(await requestUpload("a.png")).type("text/plain").send("x").expect(415);

        const { body } = await upload(await requestUpload("fake.png"), Buffer.from("this is no picture")).expect(400);
        expect(body.error).toContain("not an image");

        const path = await requestUpload("a.png");
        setMcpEnabled(false);
        await upload(path, PNG).expect(403);
    });

    it("refuses an address after 10 minutes", async () => {
        const path = await requestUpload("late.png");
        vi.useFakeTimers({ toFake: [ "Date" ], now: Date.now() + 11 * 60 * 1000 });

        await upload(path, PNG).expect(401);
    });

    it("refuses notes that are missing, hidden from assistants or protected", async () => {
        expect(await callTool("request_file_upload", { noteId: "missing", fileName: "a.png" }))
            .toEqual({ error: "Note not found" });

        const hiddenId = await createNote(app, token);
        await supertest(app).post("/etapi/attributes").auth("etapi", token, { type: "basic" })
            .send({ noteId: hiddenId, type: "label", name: "excludeFromLlm", value: "" }).expect(201);
        expect(await callTool("add_file_from_url", { noteId: hiddenId, url: "https://example.com/a.png" }))
            .toEqual({ error: "Note not found" });
        expect(safeFetch).not.toHaveBeenCalled();

        const note = becca.getNoteOrThrow(noteId);
        note.isProtected = true;
        try {
            expect(await callTool("request_file_upload", { noteId, fileName: "a.png" }))
                .toEqual({ error: "Files cannot be added to a protected note" });
        } finally {
            note.isProtected = false;
        }
    });

    it("downloads a file by its URL, and names a paper whose address has no extension", async () => {
        safeFetch.mockResolvedValue(new Response(PDF, { headers: { "content-type": "application/pdf" } }));

        const result = await callTool("add_file_from_url", { noteId, url: "https://arxiv.org/pdf/1706.03762" });

        expect(result).toMatchObject({ success: true, kind: "file", title: "1706.03762.pdf", mime: "application/pdf" });
    });

    it("reports a web page, an HTTP error and a refused address instead of storing them", async () => {
        const url = "https://example.com/paper";
        safeFetch.mockResolvedValueOnce(new Response("<html>", { headers: { "content-type": "text/html; charset=utf-8" } }));
        expect((await callTool("add_file_from_url", { noteId, url })).error).toContain("web page");

        safeFetch.mockResolvedValueOnce(new Response("", { status: 404 }));
        expect(await callTool("add_file_from_url", { noteId, url })).toEqual({ error: "The server answered HTTP 404" });

        safeFetch.mockRejectedValueOnce(new Error("URLs pointing to private/internal networks are not allowed"));
        expect((await callTool("add_file_from_url", { noteId, url })).error).toContain("private/internal");
    });
});

function setMcpEnabled(isEnabled: boolean) {
    cls.init(() => options.setOption("mcpEnabled", isEnabled ? "true" : "false"));
}

function upload(path: string, bytes: Buffer) {
    return supertest(app).post(path).type("application/octet-stream").send(bytes);
}

async function requestUpload(fileName: string) {
    const { uploadUrl, command } = await callTool("request_file_upload", { noteId, fileName });
    expect(command).toContain(uploadUrl);
    return new URL(uploadUrl).pathname;
}

async function callTool(name: string, args: object) {
    const response = await supertest(app)
        .post("/mcp")
        .set("Authorization", `Bearer ${token}`)
        .set("Accept", "application/json, text/event-stream")
        .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
        .expect(200);
    const message = JSON.parse(/^data: (.*)$/m.exec(response.text)?.[1] ?? "null");
    return JSON.parse(message.result.content[0].text);
}
