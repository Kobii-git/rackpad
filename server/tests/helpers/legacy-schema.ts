// Shared by every fixture that reconstructs schema 70 or older.
export const DOWNGRADE_TO_70 = `
  ALTER TABLE dockerContainerLinks DROP COLUMN networkObservations;
  ALTER TABLE dockerImportSources DROP COLUMN inventoryOptions;
`;
