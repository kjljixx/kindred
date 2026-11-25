import { describe, expect, it } from "vitest";
import { assertGoogleDocsCompatibilityConfig } from "../src/config.js";

const enabledConfig = {
  googleDocs: {
    compatibility: {
      mergeAdjacentLists: true,
      requireTableSeparatorParagraphs: true,
      requireParagraphsAroundTables: true,
      keepTablesOutOfLists: true,
      deleteTextOnlyAcrossTableBoundaries: true,
      disableTrailingNode: true,
      preserveInitialTableParagraph: true,
      pasteParagraphsAsListItems: true,
      splitMultiParagraphListItems: true,
      matchNestedListTypeToParent: true,
      treatArialAsDefaultFont: true,
    },
  },
};

describe("Google Docs compatibility config", () => {
  it("does not require compatibility features without an active sync", () => {
    expect(() => assertGoogleDocsCompatibilityConfig(null, {})).not.toThrow();
  });

  it("accepts an active sync when all required features are enabled", () => {
    expect(() => assertGoogleDocsCompatibilityConfig(
      { documentId: "document-1" },
      enabledConfig,
    )).not.toThrow();
  });

  it("reports every disabled required feature when sync is active", () => {
    expect(() => assertGoogleDocsCompatibilityConfig(
      { documentId: "document-1" },
      { googleDocs: { compatibility: {} } },
    )).toThrow(
      "Google Docs sync requires these compatibility features: "
      + "merge adjacent lists, require table-separator paragraphs, "
      + "require paragraphs before and after tables, keep tables out of list items, "
      + "delete only text when a selection crosses a table boundary, "
      + "disable automatic trailing paragraphs, preserve the initial paragraph before tables, "
      + "turn paragraphs pasted into a list item into list items, "
      + "split list items that hold several paragraphs into one list item per paragraph, "
      + "give nested lists the list type of their parent list, "
      + "treat Arial as the default font.",
    );
  });
});
