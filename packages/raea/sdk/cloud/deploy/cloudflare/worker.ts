// beiming-raea cloud on Cloudflare Containers (docs/cloud.feature CL10): a Worker in front of one container, which sleeps when
// it's idle and wakes on the next request. A container's disk doesn't outlive it, so the home folder (the agents'
// sign-ins, the workspace) is kept in R2 through beiming-raea cloud's BEIMING_RAEA_CLOUD_STATE: restored on start, saved on stop.
// The server checks the token itself; the Worker passes every request, WebSockets too, to the container.
import { Container, getContainer } from "@cloudflare/containers"

interface Env {
  BEIMING_RAEA: DurableObjectNamespace<BeimingRaeaCloud>
  BEIMING_RAEA_CLOUD_TOKEN: string
  BEIMING_RAEA_CLOUD_STATE: string
  BEIMING_RAEA_CLOUD_STATE_KEY: string
  BEIMING_RAEA_CLOUD_STATE_SECRET: string
  BEIMING_RAEA_AGENT?: string
  ANTHROPIC_API_KEY?: string
  OPENAI_API_KEY?: string
  GEMINI_API_KEY?: string
}

export class BeimingRaeaCloud extends Container<Env> {
  defaultPort = 8080
  sleepAfter = "15m"

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const pass = ["BEIMING_RAEA_CLOUD_TOKEN", "BEIMING_RAEA_CLOUD_STATE", "BEIMING_RAEA_CLOUD_STATE_KEY", "BEIMING_RAEA_CLOUD_STATE_SECRET", "BEIMING_RAEA_AGENT", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"] as const
    this.envVars = Object.fromEntries(pass.filter((k) => env[k]).map((k) => [k, env[k] as string]))
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return getContainer(env.BEIMING_RAEA, "beiming-raea").fetch(req)
  },
}
