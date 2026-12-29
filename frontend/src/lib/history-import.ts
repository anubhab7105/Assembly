import {
  isAssemblyBackupEnvelope,
  MAX_BACKUP_IMPORT_BYTES,
  MAX_BACKUP_IMPORT_MIB,
  MAX_HISTORY,
  MAX_HISTORY_FILE_SIZE,
  MAX_USAGE,
} from "./history-file-limits"
import type { ImportSummary } from "./storage"

export const MAX_IMPORT_FILE_SIZE = MAX_HISTORY_FILE_SIZE

type ImportFile = Pick<File, "name" | "size" | "text" | "type"> & {
  slice?: (start?: number, end?: number) => Pick<Blob, "text">
}

const PREFLIGHT_SLICE_BYTES = 128 * 1024

/** More than any ending of a backup needs once its blank space is shortened. */
const PREFLIGHT_MIN_CHARS = 1024

const TOO_LARGE_EXTERNAL_MSG =
  "This file is too large to import. Maximum allowed size is 5 MiB. Your existing history was not changed."

/** Names of the root object's keys in the start of a JSON file. The start may end anywhere. */
function rootKeys(start: string): string[] {
  const keys: string[] = []
  let depth = 0
  let lastString = ""
  let stringStart = -1
  for (let i = 0; i < start.length; i += 1) {
    const char = start[i]
    if (stringStart >= 0) {
      if (char === "\\") i += 1
      else if (char === '"') {
        lastString = start.slice(stringStart, i)
        stringStart = -1
      }
    } else if (char === '"') stringStart = i + 1
    else if (char === "{" || char === "[") depth += 1
    else if (char === "}" || char === "]") depth -= 1
    else if (char === ":" && depth === 1) keys.push(lastString)
  }
  return keys
}

function readText(source: Pick<Blob, "text">): Promise<string> {
  return source.text().catch(() => {
    throw new Error("This file could not be read. Check that you can open it, then try again. Your existing history was not changed.")
  })
}

/**
 * Read the start or the end of a file with its blank space shortened. Usually
 * that takes one slice. More are read, one at a time, while there is little text.
 */
async function readEdge(size: number, slice: NonNullable<ImportFile["slice"]>, edge: "start" | "end"): Promise<string> {
  let text = ""
  for (let done = 0; done < size && text.length < PREFLIGHT_MIN_CHARS; done += PREFLIGHT_SLICE_BYTES) {
    const next = Math.min(done + PREFLIGHT_SLICE_BYTES, size)
    const part = await readText(edge === "start" ? slice(done, next) : slice(size - next, size - done))
    text = (edge === "start" ? text + part : part + text).replace(/\s+/g, " ")
  }
  return text
}

/**
 * Reject a large file that cannot be an Assembly backup from its start and end
 * alone. Exports pass in any key order; the full file is validated after it is read.
 */
async function passesBackupPreflight(file: ImportFile): Promise<boolean> {
  const slice = file.slice?.bind(file)
  if (!slice) return false
  const start = await readEdge(file.size, slice, "start")
  if (!start.trimStart().startsWith("{")) return false
  if (rootKeys(start).some((key) => key !== "version" && key !== "history" && key !== "usage")) return false

  // In any key order, a backup ends with an array, or with its version after one.
  const end = await readEdge(file.size, slice, "end")
  return /\](?:\s*,\s*"version"\s*:\s*[\d.eE+-]+)?\s*\}\s*$/.test(end)
}

const runs = (count: number) => (count === 1 ? "1 run" : `${count} runs`)

/** Explain an import to the user, before it (``intro``, ``details``, ``action``) and after it (``result``). */
export function describeImport({ added, replaced, kept, leftOut, metricsRemoved, usageLeftOut }: ImportSummary) {
  const models = usageLeftOut === 1 ? "1 model" : `${usageLeftOut} models`
  const merged = added + replaced
  const details: string[] = []
  if (added) details.push(`${added === 1 ? "1 new run" : `${added} new runs`} will be added.`)
  if (replaced) details.push(`${runs(replaced)} you already have will be replaced by the version in the file.`)
  if (kept) details.push(`${runs(kept)} you already have will not change, because the version in the file is unfinished.`)
  if (leftOut) {
    details.push(
      `${runs(leftOut)} won't fit, because your history holds up to ${MAX_HISTORY} runs. ` +
      "To make room, cancel and delete runs you no longer need."
    )
  }
  if (metricsRemoved) {
    details.push(
      `Not everything can be stored, so the score details and claim checks of ${runs(metricsRemoved)} will be removed. ` +
      "Questions and answers stay."
    )
  }
  if (usageLeftOut) details.push(`Usage totals of ${models} won't fit, because up to ${MAX_USAGE} are kept.`)
  const done = [
    merged ? "" : "No runs were added or replaced.",
    added && `${runs(added)} added.`,
    replaced && `${runs(replaced)} replaced.`,
    leftOut && `${runs(leftOut)} didn't fit.`,
    metricsRemoved && `To save space, the score details and claim checks of ${runs(metricsRemoved)} were removed.`,
    usageLeftOut && `Usage totals of ${models} didn't fit.`,
  ]
  return {
    intro: `This file has ${runs(merged + kept + leftOut)}. ` + (merged
      ? `${merged} will be merged into the history on this device.`
      : "None will be merged into your history. Usage totals in the file, if any, will be."),
    details,
    action: merged ? `Import ${runs(merged)}` : "Import",
    result: done.filter(Boolean).join(" "),
  }
}

/**
 * Imports a history file after checking its type and size.
 * Oversized non-backup files are rejected before reading their full contents,
 * while files passing bounded preflight are fully validated as Assembly
 * version-1 backup envelopes before invoking `importJSON`.
 */
export async function importHistoryFile<T>(
  file: ImportFile,
  importJSON: (text: string) => Promise<T>
): Promise<T> {
  if (file.type !== "application/json" && !/\.json$/i.test(file.name)) {
    throw new Error("This isn't a history file. Choose the .json file you exported from Assembly. Your existing history was not changed.")
  }

  if (file.size > MAX_BACKUP_IMPORT_BYTES) {
    throw new Error(
      `This backup is too large to import. Maximum allowed backup size is ${MAX_BACKUP_IMPORT_MIB} MiB. Your existing history was not changed.`
    )
  }

  const isLargeFile = file.size > MAX_IMPORT_FILE_SIZE
  if (isLargeFile && !(await passesBackupPreflight(file))) {
    throw new Error(TOO_LARGE_EXTERNAL_MSG)
  }

  const text = await readText(file)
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

  return importJSON(text)
}