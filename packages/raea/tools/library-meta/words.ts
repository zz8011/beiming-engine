// The words the catalog gives each component: upstream's own (what it is, when to use it, how people ask for it) put
// in beiming-raea's plain voice with the other libraries' names taken out, and the phrases a person says for a kind of thing
// ("chat input", "terminal", "lower third") added by what the component is.

/** Upstream's text with the libraries' and their tooling's names out: the component is beiming-raea's now */
export function veil(s: string): string {
  return s
    .replace(/\s*(for|in) Remotion\b/g, "")
    .replace(/\bRemotion `?<Composition>`?/g, "beiming-raea composition")
    .replace(/`?@[a-z-]+\/captions`?/g, "beiming-raea's captions")
    .replace(/`@[a-z-]+\/[\w-]+`/g, "beiming-raea")
    .replace(/`?npx shadcn@latest add [^`\s]+`?/g, "`beiming-raea make component add`")
    .replace(/\b(the|a) (Remocn|remocn|snapcn) (repo|registry|site|docs)\b/gi, "the original library")
    .replace(/\bthe word Remocn\b/g, "a sample wordmark")
    .replace(/\b(Remocn|remocn|snapcn|snap-cn)[- ]ui\b/gi, "the shared UI kit")
    .replace(/\b(the|its|a) (Remocn|remocn|snapcn|snap-cn)('s)? (mark|logo|lime|brand|wordmark)\b/gi, "$1 sample $4")
    .replace(/remocn-only/gi, "not shipped")
    .replace(/\bRemotion\b/g, "beiming-raea")
    .replace(/\bshadcn\b/gi, "UI-kit")
    .replace(/\b(the|a|an) (Remocn|remocn|snapcn|snap-cn)\b/gi, "the brand")
    .replace(/\b(Remocn|remocn|snapcn|snap-cn)\b/g, "the brand")
    .replace(/(^|[.!?:]\s+)the brand/g, "$1The brand")
    .replace(/\bthe customi[sz]er\b/gi, "a form")
    .replace(/\s+—\s+/g, ": ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Other components named in `backticks` by their upstream name: ours (category/name) where we have it; where we
 *  don't, the pointer goes and the reason stays ("You need X: use `y`" becomes "You need X") */
export function relink(s: string, ours: Map<string, string>, known: Set<string>): string {
  const M = "\u0000";
  const swapped = s.replace(/`([a-z0-9]+(?:-[a-z0-9]+)*)`/g, (m, n) => (ours.has(n) ? `\`${ours.get(n)}\`` : known.has(n) ? M : m));
  if (!swapped.includes(M)) return swapped;
  return swapped
    .replace(new RegExp(`\\s*\\((${M}[,\\s]*(or\\s+|and\\s+)?)+\\)`, "g"), "")
    .replace(new RegExp(`${M}(\\s*(,|or|and)\\s*${M})+`, "g"), M)
    .replace(new RegExp(`\\s*(,|or|and)\\s*${M}`, "g"), "")
    .replace(new RegExp(`${M}\\s*(,|or|and)\\s*`, "g"), "")
    .replace(new RegExp(`[:;,.]?\\s*(then |instead )?(use|try|reach for|pair (it )?with|see|choose|pick)\\s+(the\\s+)?${M}[^.;]*`, "gi"), "")
    .replace(new RegExp(M, "g"), "another component")
    .replace(/\s+[-:;,]?\s*\.$/, ".")
    .replace(/\s+([.,;:])/g, "$1")
    .replace(/[:;,]\s*$/, "")
    .trim();
}

export type Shape = { name: string; category: string; type: string; section?: string; upstream?: string };

/** The phrases people say for what a component is, beyond its own docs' (a person asking for "a terminal", "a
 *  composer" or "a template" means one of these) */
export function phrases(i: Shape): string[] {
  const n = `${i.name} ${i.upstream ?? ""}`;
  const out: string[] = [];
  const add = (...p: string[]) => out.push(...p);
  // a whole scene to fill with your words (a product demo, a launch, a testimonial): what people mean by "a template"
  const scene = /^(product-scenes|compositions|ui-blocks|scenes|templates)$/.test(i.section ?? "") || /^(end-card|launch)$/.test(i.type) || i.category === "social";
  if (scene) add("template", "scene template", "preset");
  if (/^(looks|transitions|marks|backgrounds|depth)$/.test(i.category) || /^(effects|graphic-looks|camera|motion-graphics|filters|shaders)$/.test(i.section ?? "")) add("effect", "preset");
  // a box a person types a prompt or message into (the "composer" of a chat app)
  if (i.type === "prompt" || /^(prompt-|click-type$|input$|caret-dolly$|card-push-line$|ghost-complete$|chat-to-preview)/.test(i.name))
    add("AI prompt", "prompt box", "chat input", "composer", "chat composer", "message box", "Claude composer", "branded UI animation");
  // an AI assistant's side of it: answers, agents, voice
  if (i.type === "ai" || /^(answer-|agent-|voice-agent)/.test(i.name)) add("AI chat", "chat UI", "AI assistant", "chatbot", "LLM", "AI product demo");
  if (/^(agent-steps|terminal-)/.test(i.name)) add("Claude Code", "coding agent", "agent working");
  if (/terminal/.test(n)) add("terminal", "command line", "CLI", "shell", "console", "Claude Code terminal", "dev tool");
  if (i.type === "code") add("developer", "dev tool", "code");
  if (/cursor|click|button-press/.test(n)) add("mouse cursor", "click", "pointer");
  if (i.category === "ui") add("UI animation", "app demo", "product UI", "screen recording look");
  if (i.type === "phone" || /phone/.test(n)) add("phone mockup", "mobile app", "iPhone");
  if (/laptop|browser/.test(n) || i.type === "browser") add("laptop mockup", "browser window", "website");
  if (i.category === "text") add("text animation", "kinetic type", "kinetic typography", "title");
  if (i.category === "numbers") add("stat", "number", "counter", "big number");
  if (i.category === "charts") add("chart", "graph", "data viz");
  if (i.category === "captions") add("captions", "subtitles");
  if (i.category === "logo") add("logo reveal", "logo animation", "intro", "outro", "sting");
  if (i.type === "lower-third") add("lower third", "name title", "name tag");
  if (i.category === "transitions") add("transition", "scene change", "wipe");
  if (i.category === "backgrounds") add("background", "backdrop", "loop");
  if (i.category === "social" || i.type === "social") add("social post", "social media");
  if (i.category === "hud") add("HUD", "game overlay", "scoreboard");
  if (i.category === "gallery") add("photo gallery", "image grid", "photos");
  if (i.category === "looks") add("look", "filter", "grade");
  return out;
}
