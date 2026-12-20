// Sandbox client for calling yt-dlp operations via Durable Object
// Uses the sandbox endpoints defined in workers/app.ts

import {getSandbox} from "@cloudflare/sandbox"
import shellEscape from "shell-escape"

import type {AudioTrack} from "./import"
import {recordAttempt} from "./import-attempt.server"
import {ImportFailure} from "./import-failure.server"
import {logger} from "./logger.server"
import {
    YouTubeChallengeError,
    type YouTubeChapter,
    type YouTubePlaylistInfo,
    type YouTubeVideo,
} from "./youtube.server"

type DownloadedAudio = {
    path: string
    filename: string
    contentType: string
}

type Track = DownloadedAudio & {
    sha256: string
    byteLength: number
}

type AudioToPrepare = {
    audio: DownloadedAudio
    title: string
}

const MAX_TRACK_BYTES = 100_000_000
const MAX_TRACK_DURATION_SECONDS = 60 * 60
const PREPARE_ERROR_MARKER = "__YOTO_PREPARE_ERROR__"
const SPLIT_ERROR_MARKER = "__YOTO_SPLIT_ERROR__"

// Validate that a URL is a legitimate YouTube URL
function isYoutubeUrl(url: string): boolean {
    const youtubePatterns = [
        /^https?:\/\/(www\.)?youtube\.com\/watch\?v=[\w-]+/,
        /^https?:\/\/(www\.)?youtube\.com\/playlist\?list=[\w-]+/,
        /^https?:\/\/youtu\.be\/[\w-]+/,
    ]
    return youtubePatterns.some(pattern => pattern.test(url))
}

// Escape a single argument for safe shell interpolation
function escapeShellArg(arg: string): string {
    return shellEscape([arg])
}

function createSubshellCommand(commands: string[]): string {
    return ["(", ...commands, ")"].join("\n")
}

function parseDuration(value: string | undefined): number | undefined {
    if (!value) return undefined

    const duration = Number.parseFloat(value)
    return Number.isFinite(duration) && duration >= 0 ? duration : undefined
}

function parseVideoInfo(value: string): YouTubeVideo {
    let metadata: unknown
    try {
        metadata = JSON.parse(value)
    } catch {
        throw new Error("Failed to parse video info")
    }

    if (!metadata || typeof metadata !== "object") {
        throw new Error("Failed to parse video info")
    }

    const video = metadata as Record<string, unknown>
    if (typeof video.id !== "string" || typeof video.title !== "string") {
        throw new Error("Failed to parse video info")
    }

    const duration =
        typeof video.duration === "number" &&
        Number.isFinite(video.duration) &&
        video.duration >= 0
            ? video.duration
            : undefined

    const chapters = Array.isArray(video.chapters)
        ? video.chapters.flatMap((value): YouTubeChapter[] => {
              if (!value || typeof value !== "object") return []

              const chapter = value as Record<string, unknown>
              if (
                  typeof chapter.title !== "string" ||
                  typeof chapter.start_time !== "number" ||
                  typeof chapter.end_time !== "number" ||
                  !Number.isFinite(chapter.start_time) ||
                  !Number.isFinite(chapter.end_time) ||
                  chapter.start_time < 0 ||
                  chapter.end_time <= chapter.start_time
              ) {
                  return []
              }

              return [
                  {
                      title: chapter.title,
                      startTime: chapter.start_time,
                      endTime: chapter.end_time,
                  },
              ]
          })
        : undefined

    return {
        id: video.id,
        title: video.title,
        url: `https://www.youtube.com/watch?v=${video.id}`,
        duration,
        chapters,
    }
}

async function runExtractor(
    command: Promise<{success: boolean; stdout: string; stderr: string}>,
    failure: string,
) {
    const result = await Promise.resolve(command).catch(error => ({
        rejected: true,
        success: false,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
    }))
    if (result.success) return result

    if (
        /sign in to confirm you(?:['’]re| are) not a bot/i.test(result.stderr)
    ) {
        throw new YouTubeChallengeError()
    }
    if (/requested format is not available/i.test(result.stderr))
        throw new ImportFailure("youtube_format_unavailable")
    if (
        /video unavailable|private video|video is unavailable/i.test(
            result.stderr,
        )
    )
        throw new ImportFailure("youtube_video_unavailable")
    if ("rejected" in result) throw new ImportFailure("sandbox_failed")
    // Extractor diagnostics can include authentication instructions and URLs.
    throw new Error(failure)
}

// Get playlist/video info from YouTube via sandbox
async function getPlaylistInfo(
    env: Env,
    sandboxId: string,
    url: string,
): Promise<YouTubePlaylistInfo> {
    const startedAt = Date.now()

    // Validate URL before processing
    if (!isYoutubeUrl(url)) {
        throw new ImportFailure("youtube_invalid_url")
    }

    const sandbox = getSandbox(env.SANDBOX, sandboxId)
    const escapedUrl = escapeShellArg(url)

    // Detect if URL is a playlist
    const isPlaylist = url.includes("list=")

    if (isPlaylist) {
        const result = await runExtractor(
            sandbox.exec(
                `yt-dlp --no-check-certificates --flat-playlist --print "%(playlist_id)s\t%(playlist_title)s\t%(id)s\t%(title)s\t%(duration)s" ${escapedUrl}`,
            ),
            "Failed to get playlist info",
        )

        const lines = result.stdout.trim().split("\n").filter(Boolean)
        if (lines.length === 0) {
            throw new Error("No tracks found in playlist")
        }

        // Parse first line to get playlist info
        const [playlistId, playlistTitle] = lines[0].split("\t")

        const videos: YouTubeVideo[] = lines.map(line => {
            const [, , videoId, title, duration] = line.split("\t")
            return {
                id: videoId,
                title,
                url: `https://www.youtube.com/watch?v=${videoId}`,
                duration: parseDuration(duration),
            }
        })

        logger.info({
            message: "youtube.inspect.completed",
            sandboxId,
            sourceType: "playlist",
            sourceCount: videos.length,
            durationMs: Date.now() - startedAt,
        })

        return {id: playlistId, title: playlistTitle, videos}
    } else {
        const result = await runExtractor(
            sandbox.exec(
                `yt-dlp --no-check-certificates --dump-single-json ` +
                    `--skip-download --no-playlist ${escapedUrl}`,
            ),
            "Failed to get video info",
        )

        const output = result.stdout.trim()
        if (!output) {
            throw new Error("No video info found")
        }

        const video = parseVideoInfo(output)

        logger.info({
            message: "youtube.inspect.completed",
            sandboxId,
            sourceType: "video",
            sourceCount: 1,
            durationMs: Date.now() - startedAt,
        })

        return {
            id: video.id,
            title: video.title,
            videos: [video],
        }
    }
}

// Download a video's audio and leave it in the sandbox
async function downloadVideo(
    env: Env,
    sandboxId: string,
    video: YouTubeVideo,
    workId = video.id,
    sourceIndex?: number,
): Promise<DownloadedAudio> {
    const startedAt = Date.now()
    const sandbox = getSandbox(env.SANDBOX, sandboxId)
    const filename = `${workId}.m4a`
    const path = `/tmp/${filename}`
    const contentType = "audio/mp4"
    const escapedPath = escapeShellArg(path)
    const input = `--no-playlist ${escapeShellArg(video.url)}`

    // Remove files left behind by an interrupted attempt for the same video.
    const removePartialDownload = () =>
        sandbox.exec(`rm -f ${escapedPath} ${escapedPath}.part`)

    await removePartialDownload()

    try {
        await recordAttempt(
            "download",
            () =>
                runExtractor(
                    sandbox.exec(
                        `yt-dlp --no-check-certificates ` +
                            `--format 'bestaudio[ext=m4a]' ` +
                            `-o ${escapedPath} ${input}`,
                    ),
                    "Failed to download audio from YouTube",
                ),
            sourceIndex,
        )

        logger.info({
            message: "youtube.audio.download.completed",
            sandboxId,
            videoId: video.id,
            sourceDurationSeconds: video.duration,
            durationMs: Date.now() - startedAt,
        })

        return {path, filename, contentType}
    } catch (error) {
        await Promise.allSettled([removePartialDownload()])
        throw error
    }
}

// Split downloaded audio into chapter files without re-encoding
async function splitAudio(
    env: Env,
    sandboxId: string,
    source: DownloadedAudio,
    tracks: AudioTrack[],
    workId?: string,
): Promise<DownloadedAudio[]> {
    const startedAt = Date.now()
    const segments = tracks.map((track, index) => {
        const {startTime, endTime} = track
        if (
            startTime === undefined ||
            endTime === undefined ||
            !Number.isFinite(startTime) ||
            !Number.isFinite(endTime) ||
            startTime < 0 ||
            endTime <= startTime
        ) {
            throw new Error(`Invalid chapter range for ${track.title}`)
        }

        const filename = workId
            ? `${workId}-${String(index + 1).padStart(2, "0")}.m4a`
            : `${track.id}.m4a`
        const audio = {
            path: `/tmp/${filename}`,
            filename,
            contentType: source.contentType,
        }
        if (audio.path === source.path) {
            throw new Error(`Invalid chapter output for ${track.title}`)
        }

        return {
            audio,
            duration: endTime - startTime,
            startTime,
            title: track.title,
        }
    })

    const sandbox = getSandbox(env.SANDBOX, sandboxId)
    const escapedSourcePath = escapeShellArg(source.path)
    const escapedOutputPaths = segments.map(segment =>
        escapeShellArg(segment.audio.path),
    )
    const cleanupCommand = `rm -f ${escapedOutputPaths.join(" ")}`

    try {
        const splitCommands = segments.map(
            (segment, index) =>
                `ffmpeg -v error -y ` +
                `-ss ${segment.startTime} -i ${escapedSourcePath} ` +
                `-t ${segment.duration} -map 0:a:0 -c:a copy ` +
                `${escapedOutputPaths[index]} || ` +
                `{ printf '${SPLIT_ERROR_MARKER}\\t${index}\\n' >&2; exit 1; }`,
        )
        const splitResult = await sandbox.exec(
            createSubshellCommand(["set -e", cleanupCommand, ...splitCommands]),
        )
        if (!splitResult.success) {
            const marker = new RegExp(`${SPLIT_ERROR_MARKER}\\t(\\d+)`).exec(
                splitResult.stderr,
            )
            const segment = marker
                ? segments[Number.parseInt(marker[1], 10)]
                : undefined
            const detail = marker
                ? splitResult.stderr.replace(marker[0], "").trim()
                : splitResult.stderr

            throw new Error(
                segment
                    ? `Failed to split ${segment.title}: ${detail || "command failed"}`
                    : `Failed to split audio: ${detail}`,
            )
        }

        logger.info({
            message: "audio.split.completed",
            sandboxId,
            sourceFilename: source.filename,
            trackCount: segments.length,
            durationMs: Date.now() - startedAt,
        })

        return segments.map(segment => segment.audio)
    } catch (error) {
        await sandbox.exec(cleanupCommand)
        throw error
    }
}

function validatePreparedAudio(
    {audio, title}: AudioToPrepare,
    size: string | undefined,
    duration: string | undefined,
    hash: string | undefined,
): Track {
    const byteLength = Number.parseInt(size ?? "", 10)
    if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
        throw new Error(`Failed to measure ${title}: invalid size`)
    }

    const durationSeconds = Number.parseFloat(duration ?? "")
    if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
        throw new Error(`Failed to measure ${title}: invalid duration`)
    }

    const isTooLarge = byteLength > MAX_TRACK_BYTES
    const isTooLong = durationSeconds > MAX_TRACK_DURATION_SECONDS

    if (isTooLarge && isTooLong) {
        throw new ImportFailure(
            "audio_duration_exceeded",
            `${title} is too long and too large for Yoto. ` +
                `Tracks must be 60 minutes or shorter and 100 MB or smaller.`,
        )
    }

    if (isTooLong) {
        throw new ImportFailure(
            "audio_duration_exceeded",
            `${title} is too long for Yoto. ` +
                `Tracks must be 60 minutes or shorter.`,
        )
    }

    if (isTooLarge) {
        throw new ImportFailure(
            "audio_size_exceeded",
            `${title} is too large for Yoto. ` +
                `Tracks must be 100 MB or smaller.`,
        )
    }

    if (!hash || !/^[a-f0-9]{64}$/.test(hash)) {
        throw new Error(`Failed to hash ${title}: invalid SHA-256`)
    }

    return {...audio, sha256: hash, byteLength}
}

function getPrepareCommand(audio: DownloadedAudio, index: number): string {
    const escapedPath = escapeShellArg(audio.path)

    return (
        `size_${index}=$(stat -c %s ${escapedPath}) || ` +
        `{ printf '${PREPARE_ERROR_MARKER}\\t${index}\\tmeasure\\n' >&2; exit 1; }\n` +
        `duration_${index}=$(ffprobe -v error ` +
        `-show_entries format=duration ` +
        `-of default=noprint_wrappers=1:nokey=1 ${escapedPath}) || ` +
        `{ printf '${PREPARE_ERROR_MARKER}\\t${index}\\tmeasure\\n' >&2; exit 1; }\n` +
        `hash_${index}=$(sha256sum ${escapedPath}) || ` +
        `{ printf '${PREPARE_ERROR_MARKER}\\t${index}\\thash\\n' >&2; exit 1; }\n` +
        `printf '${index}\\t%s\\t%s\\t%s\\n' ` +
        `"$size_${index}" "$duration_${index}" "\${hash_${index}%% *}"`
    )
}

function getPrepareCommandError(
    inputs: AudioToPrepare[],
    stderr: string,
): Error {
    const marker = new RegExp(
        `${PREPARE_ERROR_MARKER}\\t(\\d+)\\t(measure|hash)`,
    ).exec(stderr)

    if (!marker) {
        return new Error(`Failed to prepare audio: ${stderr}`)
    }

    const input = inputs[Number.parseInt(marker[1], 10)]
    if (!input) {
        return new Error(`Failed to prepare audio: ${stderr}`)
    }

    const detail = stderr.replace(marker[0], "").trim()
    const operation = marker[2] === "hash" ? "hash" : "measure"
    return new Error(
        `Failed to ${operation} ${input.title}: ${detail || "command failed"}`,
    )
}

async function prepareAudioBatch(
    env: Env,
    sandboxId: string,
    inputs: AudioToPrepare[],
): Promise<Track[]> {
    if (inputs.length === 0) return []

    const startedAt = Date.now()
    const sandbox = getSandbox(env.SANDBOX, sandboxId)

    try {
        const result = await sandbox.exec(
            createSubshellCommand([
                "set -e",
                ...inputs.map(({audio}, index) =>
                    getPrepareCommand(audio, index),
                ),
            ]),
        )
        if (!result.success) {
            throw getPrepareCommandError(inputs, result.stderr)
        }

        const rows = result.stdout.trim().split("\n").filter(Boolean)
        if (rows.length !== inputs.length) {
            throw new Error("Failed to prepare audio: incomplete metadata")
        }

        const tracks = rows.map((row, index) => {
            const [rowIndex, size, duration, hash, ...extra] = row.split("\t")
            if (
                rowIndex !== String(index) ||
                extra.length > 0 ||
                size === undefined ||
                duration === undefined ||
                hash === undefined
            ) {
                throw new Error("Failed to prepare audio: invalid metadata")
            }

            return validatePreparedAudio(inputs[index], size, duration, hash)
        })

        logger.info({
            message: "audio.prepare.completed",
            sandboxId,
            trackCount: tracks.length,
            bytes: tracks.reduce((total, track) => total + track.byteLength, 0),
            durationMs: Date.now() - startedAt,
        })

        return tracks
    } catch (error) {
        await Promise.allSettled(
            inputs.map(({audio}) => removeTrack(env, sandboxId, audio)),
        )
        throw error
    }
}

// Validate and hash downloaded audio for direct upload
async function prepareAudio(
    env: Env,
    sandboxId: string,
    audio: DownloadedAudio,
    title: string,
): Promise<Track> {
    const [track] = await prepareAudioBatch(env, sandboxId, [{audio, title}])
    return track
}

// Download a track, hash it, and leave it in the sandbox for direct upload
async function prepareTrack(
    env: Env,
    sandboxId: string,
    track: YouTubeVideo,
    workId = track.id,
    sourceIndex?: number,
): Promise<Track> {
    if (
        track.duration !== undefined &&
        track.duration > MAX_TRACK_DURATION_SECONDS
    ) {
        throw new ImportFailure(
            "audio_duration_exceeded",
            `${track.title} is too long for Yoto. ` +
                `Tracks must be 60 minutes or shorter.`,
        )
    }

    const audio = await downloadVideo(
        env,
        sandboxId,
        track,
        workId,
        sourceIndex,
    )
    return prepareAudio(env, sandboxId, audio, track.title)
}

// Prepare every requested track from one source video
async function prepareTracks(
    env: Env,
    sandboxId: string,
    video: YouTubeVideo,
    tracks: AudioTrack[],
    workId?: string,
    sourceIndex?: number,
): Promise<Track[]> {
    if (tracks.length === 0) return []

    if (tracks.some(track => track.sourceId !== video.id)) {
        throw new Error(`Tracks do not belong to ${video.title}`)
    }

    const segmentedTracks = tracks.filter(
        track => track.startTime !== undefined || track.endTime !== undefined,
    )

    if (segmentedTracks.length === 0) {
        if (tracks.length !== 1) {
            throw new Error(
                `Multiple whole tracks requested for ${video.title}`,
            )
        }
        return [await prepareTrack(env, sandboxId, video, workId, sourceIndex)]
    }

    if (segmentedTracks.length !== tracks.length) {
        throw new Error(`Mixed track ranges requested for ${video.title}`)
    }

    let source: DownloadedAudio | undefined
    let chapterAudio: DownloadedAudio[] = []

    try {
        source = await downloadVideo(env, sandboxId, video, workId, sourceIndex)
        chapterAudio = await splitAudio(env, sandboxId, source, tracks, workId)

        const preparedTracks = await prepareAudioBatch(
            env,
            sandboxId,
            chapterAudio.map((audio, index) => ({
                audio,
                title: tracks[index].title,
            })),
        )

        await removeTrack(env, sandboxId, source)
        return preparedTracks
    } catch (error) {
        await Promise.allSettled(
            chapterAudio.map(audio => removeTrack(env, sandboxId, audio)),
        )
        if (source) {
            await Promise.allSettled([removeTrack(env, sandboxId, source)])
        }
        throw error
    }
}

// Upload a prepared track without moving its bytes through the Worker
async function uploadTrack(
    env: Env,
    sandboxId: string,
    track: Track,
    uploadUrl: string,
): Promise<void> {
    let parsedUploadUrl: URL
    try {
        parsedUploadUrl = new URL(uploadUrl)
    } catch {
        throw new Error("Invalid Yoto upload URL")
    }

    if (parsedUploadUrl.protocol !== "https:") {
        throw new Error("Invalid Yoto upload URL")
    }

    const sandbox = getSandbox(env.SANDBOX, sandboxId)
    const escapedPath = escapeShellArg(track.path)
    const uploadResult = await sandbox.exec(
        `curl --fail --silent --show-error ` +
            `--header ${escapeShellArg(`Content-Type: ${track.contentType}`)} ` +
            `--upload-file ${escapedPath} "$YOTO_UPLOAD_URL"`,
        {env: {YOTO_UPLOAD_URL: uploadUrl}},
    )

    if (!uploadResult.success) {
        throw new ImportFailure("yoto_upload_failed")
    }
}

// Remove a prepared track after it is uploaded or no longer needed
async function removeTrack(
    env: Env,
    sandboxId: string,
    track: DownloadedAudio,
): Promise<void> {
    const sandbox = getSandbox(env.SANDBOX, sandboxId)
    const escapedPath = escapeShellArg(track.path)
    const removeResult = await sandbox.exec(`rm -f ${escapedPath}`)

    if (!removeResult.success) {
        throw new Error(
            `Failed to remove ${track.filename}: ${removeResult.stderr}`,
        )
    }
}

async function destroySandbox(env: Env, sandboxId: string): Promise<void> {
    const sandbox = getSandbox(env.SANDBOX, sandboxId)
    await sandbox.destroy()
}

export {
    destroySandbox,
    downloadVideo,
    getPlaylistInfo,
    prepareAudio,
    prepareTrack,
    prepareTracks,
    removeTrack,
    splitAudio,
    uploadTrack,
}
export type {DownloadedAudio, Track}
