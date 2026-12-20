import {getSandbox} from "@cloudflare/sandbox"
import {z} from "zod"

const version = z.string().regex(/^[a-zA-Z0-9._+-]{1,128}$/)
const manifest = z.object({
    buildId: z.string().uuid(),
    sandboxVersion: version,
    ytDlpVersion: version,
    denoVersion: version,
    ffmpegVersion: version,
})
export type SandboxBuild = z.infer<typeof manifest>

export async function readSandboxBuild(
    env: Env,
    sandboxId: string,
): Promise<SandboxBuild | null> {
    try {
        const sandbox = getSandbox(env.SANDBOX, sandboxId)
        const result = await sandbox.exec("cat /opt/yoto-build.json")
        if (result.success) return manifest.parse(JSON.parse(result.stdout))
    } catch {
        // Older images and unavailable sandboxes must not block an import.
    }
    return null
}
