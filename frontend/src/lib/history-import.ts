import {
  isAssemblyBackupEnvelope,
  MAX_BACKUP_IMPORT_BYTES,
  MAX_BACKUP_IMPORT_MIB,
  MAX_HISTORY_FILE_SIZE,
} from "./history-file-limits"

export const MAX_IMPORT_FILE_SIZE = MAX_HISTORY_FILE_SIZE

type ImportFile = Pick<File, "size" | "text"> & {
  slice?: (start?: number, end?: number) => Pick<Blob, "text">
}

const PREFLIGHT_SLICE_BYTES = 128 * 1024

/** Prompt shown before an imported file is merged into existing history. */
export const HISTORY_IMPORT_CONFIRMATION =
  "Import this history file? Imported runs will be merged with your existing history. " +
  "Runs with matching IDs are replaced; everything else stays. This cannot be undone."

const TOO_LARGE_EXTERNAL_MSG =
  "This file is too large to import. Maximum allowed size is 5 MiB. Your existing history was not changed."

/**
 * Collects keys that belong to the root object only (nesting depth 1).
 *
 * Nested keys such as usage `provider`/`model` fields are ignored. Callers
 * scanning a suffix that resumes inside the root object pass `initialDepth`.
 * String contents and escapes are skipped so braces inside values do not
 * change the tracked depth.
 */
function extractTopLevelKeys(snippet: string, initialDepth = 0): string[] {
  const keys: string[] = []
  let depth = initialDepth
  let index = 0

  while (index < snippet.length) {
    const char = snippet[index]

    if (char === '"') {
      let end = index + 1
      let value = ""
      while (end < snippet.length) {
        const current = snippet[end]
        if (current === "\\") {
          value += snippet[end + 1] ?? ""
          end += 2
          continue
        }
        if (current === '"') break
        value += current
        end += 1
      }
      if (end >= snippet.length) break

      let after = end + 1
      while (after < snippet.length && /\s/.test(snippet[after])) after += 1
      if (depth === 1 && snippet[after] === ":") keys.push(value)

      index = end + 1
      continue
    }

    if (char === "{" || char === "[") depth += 1
    else if (char === "}" || char === "]") depth -= 1

    index += 1
  }

  return keys
}

async function passesBackupPreflight(file: ImportFile): Promise<boolean> {
  if (typeof file.slice !== "function") return false
  const head = await file.slice(0, PREFLIGHT_SLICE_BYTES).text()
  if (!head.trimStart().startsWith("{")) return false

  const tailStart = Math.max(0, file.size - PREFLIGHT_SLICE_BYTES)
  const tail = await file.slice(tailStart, file.size).text()
  if (!tail.trimEnd().endsWith("}")) return false

  const hasVersion1 = /"version"\s*:\s*1\b/.test(head) || /"version"\s*:\s*1\b/.test(tail)
  const hasHistoryArray = /"history"\s*:\s*\[/.test(head) || /"history"\s*:\s*\[/.test(tail)
  const hasUsageArray = /"usage"\s*:\s*\[/.test(head) || /"usage"\s*:\s*\[/.test(tail)
  if (!hasVersion1 || !hasHistoryArray || !hasUsageArray) return false

  // An empty history array cannot legitimately produce a backup > 5 MiB.
  if (/"history"\s*:\s*\[\s*\]/.test(head) || /"history"\s*:\s*\[\s*\]/.test(tail)) {
    return false
  }

  // Reject any root-level key that is not version, history, or usage. Nested
  // keys (for example usage `provider` entries) are not top-level keys.
  for (const key of extractTopLevelKeys(head)) {
    if (key !== "version" && key !== "history" && key !== "usage") return false
  }

  const lastBracketIndex = tail.lastIndexOf("]")
  if (lastBracketIndex !== -1) {
    // The last `]` closes the final top-level array, so the suffix resumes
    // inside the root object.
    const tailSuffix = tail.slice(lastBracketIndex + 1)
    for (const key of extractTopLevelKeys(tailSuffix, 1)) {
      if (key !== "version" && key !== "history" && key !== "usage") return false
    }
  }

  const tailClosing = tail.trimEnd()
  const validTailEnd =
    /\}(?:\s*\])?\s*,?\s*"(?:usage|version)"\s*:\s*(?:\[[^\]]*\]|1)\s*\}$/.test(tailClosing) ||
    /\}\s*\]\s*\}$/.test(tailClosing)
  if (!validTailEnd) {
    return false
  }

  return true
}

/**
 * Imports a history file after checking its size.
 * Oversized non-backup files are rejected before reading their full contents,
 * while files passing bounded preflight are fully validated as Assembly
 * version-1 backup envelopes before invoking `importJSON`.
 */
export async function importHistoryFile(
  file: ImportFile,
  importJSON: (text: string) => Promise<unknown>
): Promise<void> {
  if (file.size > MAX_BACKUP_IMPORT_BYTES) {
    throw new Error(
      `This backup is too large to import. Maximum allowed backup size is ${MAX_BACKUP_IMPORT_MIB} MiB. Your existing history was not changed.`
    )
  }

  const isLargeFile = file.size > MAX_IMPORT_FILE_SIZE
  if (isLargeFile && !(await passesBackupPreflight(file))) {
    throw new Error(TOO_LARGE_EXTERNAL_MSG)
  }

  const text = await file.text()
  if (isLargeFile) {
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      throw new Error(TOO_LARGE_EXTERNAL_MSG)
    }
    if (!isAssemblyBackupEnvelope(raw)) {
      throw new Error(TOO_LARGE_EXTERNAL_MSG)
    }
  }

  await importJSON(text)
}

/**
 * Asks for explicit confirmation, then imports the file.
 *
 * Confirmation happens before the file is read, so cancelling performs no
 * reads and no writes. Returns false when the user cancels and true once the
 * import has been applied; validation and merge errors propagate to the caller.
 */
export async function confirmAndImportHistoryFile(
  file: ImportFile,
  importJSON: (text: string) => Promise<unknown>,
  confirm: (message: string) => boolean = (message) => window.confirm(message),
): Promise<boolean> {
  if (!confirm(HISTORY_IMPORT_CONFIRMATION)) return false
  await importHistoryFile(file, importJSON)
  return true
}
