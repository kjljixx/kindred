export const CONFIG = {
  chat: {
    model: "openrouter/openai/gpt-6-luna",
  },
  googleDocs: {
    sync: {
      pollIntervalMs: 200,
      maxRejectedPushAttempts: 3, // a push Google rejects with a 4xx this many times is dropped and the editor is reset to the Google Doc
      readbackAttempts: 3, // readback after a successful batchUpdate is best-effort and never re-sends the batch
      readbackRetryDelayMs: 500,
      detectRemoteEditsDuringPush: true, // pull when the revision a push produced differs from the revision the readback saw
      detectForeignEditsAfterPush: true, // after a push, pull when the readback text differs from the pushed editor text (a remote edit landed before the push)
      rebasePendingEdits: true, // a pull merges unsent local edits into the Google Doc; false makes the pull replace them
      maxRebaseDiffCells: 250000, // blocks(old) x blocks(new) above which a rebase diff replaces the changed region as one step
    },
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
  debug: {
    enabled: false,
    verbose: false,
    verifyGoogleDocsPush: false, // after each push, compare the Google Doc readback with what a pull would produce
    scopes: {
      input: true,
      editor: true,
      app: true,
      diff: true,
      align: true,
      merge: true,
      review: true,
    },
  },
  export: {
    invertColorsForDarkMode: true, // whether or not to invert colors during import/export to account for the fact that Kindred is a dark mode editor
    diffModeExport: "styledDiff", // "text" | "styledDiff"
    defaultFormat: "docx", // "docx" | "md" | "html" | "txt" | "pdf"
  },
};

const REQUIRED_GOOGLE_DOCS_COMPATIBILITY_FEATURES = {
  mergeAdjacentLists: "merge adjacent lists",
  requireTableSeparatorParagraphs: "require table-separator paragraphs",
  requireParagraphsAroundTables: "require paragraphs before and after tables",
  keepTablesOutOfLists: "keep tables out of list items",
  deleteTextOnlyAcrossTableBoundaries: "delete only text when a selection crosses a table boundary",
  disableTrailingNode: "disable automatic trailing paragraphs",
  preserveInitialTableParagraph: "preserve the initial paragraph before tables",
  pasteParagraphsAsListItems: "turn paragraphs pasted into a list item into list items",
  splitMultiParagraphListItems: "split list items that hold several paragraphs into one list item per paragraph",
  matchNestedListTypeToParent: "give nested lists the list type of their parent list",
  treatArialAsDefaultFont: "treat Arial as the default font",
};

export function assertGoogleDocsCompatibilityConfig(googleDocsSync, config = CONFIG) {
  if (!googleDocsSync) return;
  const compatibility = config.googleDocs?.compatibility;
  const disabledFeatures = Object.entries(REQUIRED_GOOGLE_DOCS_COMPATIBILITY_FEATURES)
    .filter(([key]) => compatibility?.[key] !== true)
    .map(([, label]) => label);
  if (disabledFeatures.length) {
    throw new Error(
      `Google Docs sync requires these compatibility features: ${disabledFeatures.join(", ")}. `
      + "Enable them in CONFIG.googleDocs.compatibility.",
    );
  }
}
