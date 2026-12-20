import type {ImportProgress} from "~/lib/import-utils"

type Import = {
    id: string
    cardId: string
    youtubeUrl: string
    splitByChapters: boolean
}

type ImportWorkflowParams = Import & {
    credential: string
}

type AudioTrack = {
    id: string
    sourceId: string
    title: string
    url: string
    duration?: number
    startTime?: number
    endTime?: number
}

type ImportResult =
    | {
          status: "success"
          message: string
          added: number
          skipped: number
          description?: string
      }
    | {
          status: "error"
          error: string
      }

type ImportWorkflowResult = {
    importId: string
} & Extract<ImportResult, {status: "success"}>

type ImportSuccess = Extract<ImportResult, {status: "success"}>

export const YOUTUBE_CHALLENGE = "YouTubeChallengeError"

type ImportStreamEvent =
    | ({type: "progress"} & ImportProgress)
    | ({type: "complete"; success: true} & Omit<ImportSuccess, "status">)
    | {type: "error"; error: string; code?: typeof YOUTUBE_CHALLENGE}

function getImportSandboxId(cardImport: Import): string {
    return `import-${cardImport.id}`
}

export {getImportSandboxId}
export type {
    AudioTrack,
    Import,
    ImportResult,
    ImportStreamEvent,
    ImportSuccess,
    ImportWorkflowParams,
    ImportWorkflowResult,
}
