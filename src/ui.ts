import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getSessionRef } from "./registry.js";
import type { SessionInfo } from "./types.js";

// No runtime import from @oh-my-pi/pi-tui: OMP 19.2 replaced its component API, and the
// extension must load on hosts from either side of that change. Types come from the
// extension API so they track whichever host is installed.
type AutocompleteProviderFactory = Parameters<ExtensionContext["ui"]["addAutocompleteProvider"]>[0];
type AutocompleteProvider = Parameters<AutocompleteProviderFactory>[0];
type AutocompleteItem = Parameters<AutocompleteProvider["applyCompletion"]>[3];

interface PeerMessageDetails {
  peerMessageId: string;
  toSessionId: string;
  from: { sessionId: string; name: string; cwd: string };
  summary?: string;
  body: string;
  sentAt: number;
}

const TAB = "   ";
const ELLIPSIS = "…";
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function plainText(text: string): string {
  return stripVTControlCharacters(text)
    .replaceAll("\t", TAB)
    .replace(/\r\n?|\u2028|\u2029/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

function singleLine(text: string): string {
  return plainText(text).replace(/\s+/g, " ").trim();
}

/** Grapheme clusters with their terminal column width; one wider than `width` becomes "?". */
function* cells(text: string, width: number): Generator<[string, number]> {
  for (const { segment } of graphemes.segment(text)) {
    const columns = Bun.stringWidth(segment);
    yield columns > width ? ["?", 1] : [segment, columns];
  }
}

function truncateRow(text: string, width: number): string {
  if (Bun.stringWidth(text) <= width) return text;
  let row = "";
  let used = 0;
  for (const [segment, columns] of cells(text, width)) {
    if (used + columns > width - 1) break;
    row += segment;
    used += columns;
  }
  return row + ELLIPSIS;
}

/** Breaks at the column limit, keeping every space so peer-supplied code keeps its indentation. */
function wrapLiteral(line: string, width: number): string[] {
  const rows: string[] = [];
  let row = "";
  let used = 0;
  for (const [segment, columns] of cells(line, width)) {
    if (used > 0 && used + columns > width) {
      rows.push(row);
      row = "";
      used = 0;
    }
    row += segment;
    used += columns;
  }
  rows.push(row);
  return rows;
}

export function registerPeerRenderer(pi: ExtensionAPI, currentSessionId: () => string): void {
  pi.registerMessageRenderer<PeerMessageDetails>("peer-message", (message, options) => {
    const details = message.details;
    const name = singleLine(details?.from.name ?? "") || "peer";
    const ref = singleLine(getSessionRef(details?.from.sessionId ?? ""));
    const body = plainText(details?.body ?? (typeof message.content === "string" ? message.content : ""));
    const summary = singleLine(details?.summary ?? "") || singleLine(body.split("\n", 1)[0] ?? "");
    const header = `peer ${name} [${ref}]: ${summary}`;
    let cached: { width: number; rows: string[] } | undefined;

    return {
      render(width) {
        // Check on every render: a previously built component can outlive a session switch.
        if (details?.toSessionId !== currentSessionId()) return [];
        if (width <= 0) return [""];
        if (!options.expanded) return [truncateRow(header, width)];
        if (cached?.width !== width) {
          cached = { width, rows: `${header}\n${body}`.split("\n").flatMap((line) => wrapLiteral(line, width)) };
        }
        return cached.rows;
      },
      invalidate() {
        cached = undefined;
      },
    };
  });
}

function peerPrefix(line: string, cursorCol: number): string | undefined {
  // Use the built-in file provider's token boundaries, including quoted/assigned tokens.
  return line.slice(0, cursorCol).match(/(?:^|[ \t"'=])(@[^\s"'=]*)$/)?.[1];
}

export function installPeerAutocomplete(ctx: ExtensionContext, listPeers: () => Promise<SessionInfo[]>): void {
  if (!ctx.hasUI || typeof ctx.ui?.addAutocompleteProvider !== "function") return;

  ctx.ui.addAutocompleteProvider((baseProvider) => {
    // Identity, rather than value, keeps identically named file items with their own provider.
    const peerItems = new WeakSet<AutocompleteItem>();

    const overrides: Pick<AutocompleteProvider, "getSuggestions" | "applyCompletion"> = {
      async getSuggestions(lines, cursorLine, cursorCol, signal, onPartial) {
        const baseResult = await baseProvider.getSuggestions(lines, cursorLine, cursorCol, signal, onPartial);
        const prefix = peerPrefix(lines[cursorLine] ?? "", cursorCol);
        if (!prefix || signal?.aborted || (baseResult && baseResult.prefix !== prefix)) return baseResult;

        const query = prefix.slice(1).toLowerCase();
        const sessions = await listPeers();
        if (signal?.aborted) return baseResult;
        const items = sessions
          .filter((session) => session.name.toLowerCase().includes(query) || session.id8.toLowerCase().includes(query))
          .map((session) => {
            const item: AutocompleteItem = {
              value: `@${session.name} [${session.id8}]`,
              label: `@${session.name} [${session.id8}]`,
              description: `${session.effectiveStatus} - ${session.cwd}`,
            };
            peerItems.add(item);
            return item;
          });
        if (items.length === 0) return baseResult;
        return { items: [...items, ...(baseResult?.items ?? [])], prefix };
      },
      applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
        const line = lines[cursorLine] ?? "";
        const livePrefix = peerPrefix(line, cursorCol);
        if (!peerItems.has(item) || !livePrefix) {
          return baseProvider.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
        }
        const before = line.slice(0, cursorCol - livePrefix.length);
        const after = line.slice(cursorCol);
        const newLines = [...lines];
        newLines[cursorLine] = `${before}${item.value} ${after}`;
        return { lines: newLines, cursorLine, cursorCol: before.length + item.value.length + 1 };
      },
    };

    // Every other member goes to the base provider, including optional hooks newer hosts add
    // (OMP 19 added trySyncModelMentionCompletion), bound so its private state stays reachable.
    return new Proxy(baseProvider, {
      get(target, property) {
        if (property === "getSuggestions" || property === "applyCompletion") return overrides[property];
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  });
}
