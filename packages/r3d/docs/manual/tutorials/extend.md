---
title: "Extend beiming-r3d with the SDK"
summary: "Compositions and the rules they keep are TypeScript on beiming-r3d's SDK: write one, render it, post it to the feed with the feed's tools, or ask your agent to make new feed items and rules for you."
order: 8
sources: ["sdk/r3d/src", "sdk/r3d/src/brief.ts", "apps/app/src/acp/protocol.ts", "docs/manual/examples/title.tsx", "apps/direction/src/check.rs"]
tutorial: "extend"
---

Everything beiming-r3d makes and every setting it keeps is TypeScript you can read and write. This tutorial writes a small
composition, renders it, posts it to the feed, writes a rule it must keep, and then hands the same jobs to an agent.

## The SDK

beiming-r3d's SDK is TypeScript. A composition imports from beiming-r3d, and its sub-paths hold the rest: cameras, lights, materials,
physics, text and sound. Because it's ordinary TypeScript, your agent writes it the way it writes any other code, and
you can read every line it wrote.

## A composition

Here is a small composition, a title. It registers one composition with its size, frame rate and length, and each word
springs up into place four frames after the one before it. beiming-r3d renders it frame by frame. Render one frame as a
still to look at it, then render the whole piece to an MP4.

## Post it to the feed

The agents beiming-r3d starts get the feed's own tools. Feed post puts a render, a still, a sound or a game into the project's
feed. It takes a title and the file, and to post a new version, it names the item it replaces, with one line on what
changed. Feed propose suggests something to make next, for you to accept first.

## A rule from code

The rules every piece keeps are a TypeScript file too: the project's taste. It exports taste, from beiming-r3d slash brief,
with lines in plain words, and a line beiming-r3d can measure carries the check that holds it. Run beiming-r3d check, and every
composition is held to every line. Agents in the app add a line with the rule add tool.

## Ask your agent instead

So you rarely write any of this yourself. Ask your agent in plain words, in New chat. It writes the composition, checks
it, renders it, and posts it to the feed. Tell it a rule, and it adds the line and checks the work against it. You review
what lands, and leave notes, as you would on anything else.

## Extend the engine

Underneath, beiming-r3d runs on the Bevy game engine. The SDK's sub-paths follow Bevy's own crates, so a Bevy example's ideas
map straight onto beiming-r3d, and the SDK reference lists every import path and what it exports. When you need something the
SDK doesn't have yet, write it as your own component, and every composition can import it.

```tsx
// docs/manual/examples/title.tsx, in short: each word springs up four frames after the last
const p = spring({ frame, fps, delay: i * 4, config: { damping: 14, stiffness: 160 } });
registerRoot(() => <Composition id="title" component={Title} width={1920} height={1080} fps={30} durationInFrames={60} />);
```

```sh
beiming-r3d render title.tsx --frame 30 -o title.png     # one frame, to look at
beiming-r3d render title.tsx -o title.mp4                # the whole piece
beiming-r3d check .                                      # every composition, held to every rule
```

```ts
// taste.ts
import { taste } from "beiming-r3d/brief";

export default taste({
  title: "Rules",
  sections: [
    {
      heading: "Every piece",
      rules: [
        { text: "A person watches it to the end before it ships." },
        { text: "Titles sit above three quarters of the frame.", check: { form: "text-above", value: 75 } },
      ],
    },
  ],
});
```

Next: [Work as a team](teams.md).
