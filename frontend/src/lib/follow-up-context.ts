export interface FollowUpTurnContext {
  question: string
  answer?: string | null
}

export const MAX_REQUEST_QUESTION_CHARS = 2000

/**
 * Formats a follow-up prompt that includes recent turn context while staying
 * within the backend's 2000-character question limit.
 */
export function buildFollowUpQuestion(
  currentQuestion: string,
  priorTurns: FollowUpTurnContext[],
  maxChars: number = MAX_REQUEST_QUESTION_CHARS,
): string {
  const trimmedCurrent = currentQuestion.trim()
  if (priorTurns.length === 0) {
    return trimmedCurrent.slice(0, maxChars)
  }

  const contextHeader = "Prior conversation context:\n"
  const followUpHeader = "\n\nFollow-up question:\n"
  const overhead = contextHeader.length + followUpHeader.length + trimmedCurrent.length
  if (overhead >= maxChars - 60) {
    return trimmedCurrent.slice(0, maxChars)
  }

  const remainingBudget = maxChars - overhead
  const blocks: string[] = []
  let used = 0

  for (let i = priorTurns.length - 1; i >= 0; i -= 1) {
    const turn = priorTurns[i]
    const q = turn.question.trim().replace(/\s+/g, " ").slice(0, 220)
    const rawAnswer = (turn.answer ?? "").trim().replace(/\s+/g, " ")
    const separatorLen = blocks.length > 0 ? 1 : 0
    const available = remainingBudget - used - separatorLen
    const prefix = `- Q: ${q}\n  A: `
    if (available <= prefix.length + 12) {
      break
    }
    const maxAnswerLen = Math.min(420, available - prefix.length)
    const a = rawAnswer ? rawAnswer.slice(0, maxAnswerLen) : "(no final answer yet)"
    const block = `${prefix}${a}`
    if (used + separatorLen + block.length <= remainingBudget) {
      blocks.unshift(block)
      used += separatorLen + block.length
    } else {
      break
    }
  }

  if (blocks.length === 0) {
    return trimmedCurrent.slice(0, maxChars)
  }

  return `${contextHeader}${blocks.join("\n")}${followUpHeader}${trimmedCurrent}`
}
