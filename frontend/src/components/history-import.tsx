"use client"

import { useEffect, useRef, useState } from "react"
import { usePathname } from "next/navigation"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useToast } from "@/components/ui/toast"
import { describeImport, importHistoryFile } from "@/lib/history-import"
import { storage, type ImportSummary } from "@/lib/storage"

interface ImportQuestion {
  summary: ImportSummary
  /** The import was confirmed before, but it would now do something else. */
  again: boolean
  answer: (confirmed: boolean) => void
}

interface ImportOperation {
  confirmed: boolean
  decline: () => void
}

/** Import flow shared by the sidebar and the history page. Render ``importDialog`` next to the button. */
export function useHistoryImport() {
  const { toast } = useToast()
  const [importing, setImporting] = useState(false)
  const [question, setQuestion] = useState<ImportQuestion | null>(null)

  // An effect runs once the button is enabled again and can take the focus.
  const [returnFocus, setReturnFocus] = useState<{ to: Element | null }>({ to: null })
  useEffect(() => {
    if (document.activeElement === document.body && returnFocus.to instanceof HTMLElement) returnFocus.to.focus()
  }, [returnFocus])

  // Leaving the page declines the import, whether it is asking or still reading.
  // The sidebar stays mounted between pages, so the path counts too.
  const pathname = usePathname()
  const current = useRef<ImportOperation | null>(null)
  useEffect(() => () => {
    current.current?.decline()
    current.current = null
    setImporting(false)
  }, [pathname])

  const askToMerge = (summary: ImportSummary, operation: ImportOperation) =>
    new Promise<boolean>((resolve) => {
      if (current.current !== operation) {
        resolve(false)
        return
      }
      operation.decline = () => {
        setQuestion(null)
        resolve(false)
      }
      // Nothing is being imported while the question is open.
      setImporting(false)
      setQuestion({
        summary,
        again: operation.confirmed,
        answer: (confirmed) => {
          operation.confirmed = confirmed
          setQuestion(null)
          setImporting(confirmed)
          resolve(confirmed)
        },
      })
    })

  const importFrom = async (input: HTMLInputElement) => {
    const file = input.files?.[0]
    if (!file || importing || question) return
    // Inputs do not fire change again for the same file, so allow a retry.
    input.value = ""
    const operation: ImportOperation = { confirmed: false, decline: () => {} }
    current.current = operation
    // The button is disabled while importing, which drops keyboard focus.
    const button = document.activeElement
    setImporting(true)
    try {
      const summary = await importHistoryFile(file, (text) => storage.importJSON(text, (summary) => askToMerge(summary, operation)))
      if (summary) {
        toast({ title: "Import complete", description: describeImport(summary).result, variant: "success" })
      } else if (current.current !== operation) {
        toast({ title: "Import cancelled", description: "You opened another page, so nothing was imported." })
      }
    } catch (error) {
      toast({
        title: "Import failed",
        description: error instanceof Error
          ? error.message
          : "Check that this is a valid Assembly history export and try again.",
        variant: "danger",
        duration: 7000,
      })
    } finally {
      // Another page may have started its own import by now.
      if (current.current === operation) {
        current.current = null
        setImporting(false)
        setReturnFocus({ to: button })
      }
    }
  }

  const text = question && describeImport(question.summary)
  const importDialog = (
    <Dialog open={question !== null} onOpenChange={(open) => { if (!open) question?.answer(false) }}>
      {question && text && (
        <DialogContent className="max-h-[85vh] overflow-y-auto rounded-2xl border border-border p-6 sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-lg font-bold">Import this history file?</DialogTitle>
            <DialogDescription>
              {question.again && "Your history or the free storage changed, so please check this again. "}
              {text.intro}
            </DialogDescription>
          </DialogHeader>
          {text.details.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-sm">
              {text.details.map((line) => <li key={line}>{line}</li>)}
            </ul>
          )}
          <DialogFooter className="m-0 border-0 bg-transparent p-0 pt-2">
            <Button type="button" variant="outline" onClick={() => question.answer(false)}>Cancel</Button>
            <Button type="button" onClick={() => question.answer(true)}>{text.action}</Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  )

  return { importing, importFrom, importDialog }
}
