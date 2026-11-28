import { describe, expect, it } from "vitest";
import { describeLinkBox, dialogChoice, googleDocumentUrl } from "../src/syncDialogModel.js";

const LINK = "https://docs.google.com/document/d/abc123/edit";

describe("describeLinkBox", () => {
  it("creates a new doc when the box is empty", () => {
    const box = describeLinkBox({ value: "  " });
    expect(box.kind).toBe("new");
    expect(box.name.text).toBe("A new Google Doc will be created");
    expect(box.primary).toEqual({ label: "Create new doc", disabled: false });
  });

  it("rejects text that is not a Google Docs link", () => {
    const box = describeLinkBox({ value: "hello" });
    expect(box.kind).toBe("invalid");
    expect(box.primary.disabled).toBe(true);
  });

  it("waits for the title lookup before allowing sync", () => {
    const pending = describeLinkBox({ value: LINK });
    expect(pending.name.text).toBe("Looking up link…");
    expect(pending.primary).toEqual({ label: "Sync", disabled: true });

    const stale = describeLinkBox({ value: LINK, lookup: { documentId: "other", status: "found", title: "Other" } });
    expect(stale.name.text).toBe("Looking up link…");
  });

  it("names the doc and links to it once found", () => {
    const box = describeLinkBox({ value: LINK, lookup: { documentId: "abc123", status: "found", title: "Q3 review" } });
    expect(box.name).toEqual({ text: "Q3 review", href: googleDocumentUrl("abc123") });
    expect(box.primary).toEqual({ label: "Sync", disabled: false });
  });

  it("disables sync when the doc is missing", () => {
    const box = describeLinkBox({ value: LINK, lookup: { documentId: "abc123", status: "missing" } });
    expect(box.name.text).toBe("Couldn't find that doc");
    expect(box.primary.disabled).toBe(true);
  });

  it("offers Done for the doc already synced, even before the lookup returns", () => {
    const box = describeLinkBox({ value: LINK, linkedDocumentId: "abc123" });
    expect(box.primary).toEqual({ label: "Done", disabled: false });
  });
});

describe("dialogChoice", () => {
  it("maps each box state to a result", () => {
    const found = { documentId: "abc123", status: "found", title: "Q3 review" };
    expect(dialogChoice(describeLinkBox({ value: "" }), "")).toEqual({ kind: "new" });
    expect(dialogChoice(describeLinkBox({ value: ` ${LINK} `, lookup: found }), ` ${LINK} `)).toEqual({ kind: "link", link: LINK });
    expect(dialogChoice(describeLinkBox({ value: LINK, linkedDocumentId: "abc123", lookup: found }), LINK)).toBeNull();
    expect(dialogChoice(describeLinkBox({ value: "hello" }), "hello")).toBeNull();
    expect(dialogChoice(describeLinkBox({ value: LINK }), LINK)).toBeNull();
  });
});
