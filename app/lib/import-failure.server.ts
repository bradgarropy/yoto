import {YOUTUBE_CHALLENGE} from "./import"

// Keep diagnostics out of the event stream. New reasons require a public message.
export const failureMessages = {
    youtube_sign_in_required:
        "YouTube asked for sign-in, so we couldn’t import this link. You can try the same link again later.",
    youtube_format_unavailable:
        "YouTube didn’t offer a supported audio format for this video.",
    youtube_video_unavailable: "This YouTube video is unavailable.",
    youtube_invalid_url: "Enter a valid YouTube video or playlist URL.",
    audio_duration_exceeded: "Yoto tracks must be 60 minutes or shorter.",
    audio_size_exceeded: "Yoto tracks must be 100 MB or smaller.",
    card_capacity_exceeded:
        "This import would exceed Yoto’s 100-track card limit.",
    yoto_upload_failed: "The audio upload to Yoto failed.",
    sandbox_failed:
        "The audio processor is unavailable. Please try again later.",
    workflow_creation_failed: "Unable to start import.",
    unknown: "The import failed. Please try again later.",
}

export type ImportFailureReason = keyof typeof failureMessages

export function shouldRetryImport(
    reason: ImportFailureReason,
    attempt: number,
) {
    switch (reason) {
        case "youtube_sign_in_required":
            return attempt < 2
        case "youtube_invalid_url":
        case "youtube_video_unavailable":
        case "youtube_format_unavailable":
        case "audio_duration_exceeded":
        case "audio_size_exceeded":
        case "card_capacity_exceeded":
        case "workflow_creation_failed":
            return false
        default:
            return true
    }
}

export type ImportStage =
    | "inspect_video"
    | "check_card_capacity"
    | "process_audio"
    | "update_card"

export type StepFailure =
    | {
          reason: "card_capacity_exceeded"
          existingTrackCount: number
          incomingTrackCount: number
      }
    | {
          reason: Exclude<
              ImportFailureReason,
              "card_capacity_exceeded" | "workflow_creation_failed"
          >
      }

// The workflow runtime may serialize an Error across a step boundary.
export class ImportFailure extends Error {
    constructor(
        reason: ImportFailureReason,
        message = failureMessages[reason],
    ) {
        super(message)
        this.name = reason
    }
}

function isReason(name: string): name is ImportFailureReason {
    return Object.prototype.hasOwnProperty.call(failureMessages, name)
}

export function failureReason(
    name: string,
): Exclude<
    ImportFailureReason,
    "card_capacity_exceeded" | "workflow_creation_failed"
> {
    if (name === YOUTUBE_CHALLENGE) return "youtube_sign_in_required"
    return isReason(name) &&
        name !== "card_capacity_exceeded" &&
        name !== "workflow_creation_failed"
        ? name
        : "unknown"
}
