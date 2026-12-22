/**
 * Single-use permits to upload one file into one note.
 *
 * MCP carries text, so an assistant cannot pass a PDF through a tool call. It asks for a ticket
 * instead and sends the bytes over plain HTTP. The ticket stands in for the ETAPI token, which the
 * assistant's model never sees, and it opens nothing but the note it was issued for.
 */

import { randomSecureToken } from "../utils.js";

const TICKET_LIFETIME_MS = 10 * 60 * 1000;
/** Bounds the memory that a client which asks for tickets and never uses them can hold. */
const MAX_OPEN_TICKETS = 200;

export interface UploadTicket {
    noteId: string;
    fileName: string;
}

const tickets = new Map<string, UploadTicket & { expiresAt: number }>();

export function issueUploadTicket(ticket: UploadTicket): string {
    const now = Date.now();
    for (const [ id, { expiresAt } ] of tickets) {
        if (expiresAt <= now) {
            tickets.delete(id);
        }
    }
    // A Map iterates in insertion order, so the first ticket is the oldest.
    for (const id of tickets.keys()) {
        if (tickets.size < MAX_OPEN_TICKETS) {
            break;
        }
        tickets.delete(id);
    }

    const id = randomSecureToken(32).replace(/[^a-zA-Z0-9]/g, "");
    tickets.set(id, { ...ticket, expiresAt: now + TICKET_LIFETIME_MS });
    return id;
}

/** Returns what the ticket permits and invalidates it, or `null` for one that is unknown, used or expired. */
export function redeemUploadTicket(id: string): UploadTicket | null {
    const ticket = tickets.get(id);
    tickets.delete(id);
    if (!ticket || ticket.expiresAt <= Date.now()) {
        return null;
    }
    return { noteId: ticket.noteId, fileName: ticket.fileName };
}
