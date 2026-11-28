import { googleDocumentIdFromUrl } from "./gdocsSync.js";

export function googleDocumentUrl(documentId) {
  return `https://docs.google.com/document/d/${documentId}/edit`;
}

/**
 * What the link box means right now, and what the dialog should show for it.
 * `lookup` is the title lookup for the link in the box: { documentId, status, title }.
 */
export function describeLinkBox({ value, linkedDocumentId = null, lookup = null }) {
  const trimmed = String(value || "").trim();
  if (!trimmed) {
    return {
      kind: "new",
      documentId: null,
      name: { text: "A new Google Doc will be created" },
      primary: { label: "Create new doc", disabled: false },
    };
  }
  const documentId = googleDocumentIdFromUrl(trimmed);
  if (!documentId) {
    return {
      kind: "invalid",
      documentId: null,
      name: { text: "That is not a Google Docs link" },
      primary: { label: "Sync", disabled: true },
    };
  }
  const unchanged = documentId === linkedDocumentId;
  const found = lookup?.documentId === documentId ? lookup : null;
  const name = found?.status === "found"
    ? { text: found.title, href: googleDocumentUrl(documentId) }
    : { text: found?.status === "missing" ? "Couldn't find that doc" : "Looking up link…" };
  return {
    kind: "link",
    documentId,
    name,
    primary: unchanged
      ? { label: "Done", disabled: false }
      : { label: "Sync", disabled: found?.status !== "found" },
  };
}

/** The result the dialog resolves with when the primary button is pressed; null means nothing to do. */
export function dialogChoice(box, value) {
  if (box.kind === "new") return { kind: "new" };
  if (box.kind === "link" && !box.primary.disabled && box.primary.label === "Sync") {
    return { kind: "link", link: String(value).trim() };
  }
  return null;
}
