# Cutting: what each cut does to the story

The story says what a piece is about. The cut decides what each moment means, because a shot means what it's cut
against. Kuleshov's neutral face read as hunger, grief or desire depending on the shot beside it. The original footage
is lost and the one study with data is small, but Mobbs et al. (2006) found the effect in fMRI. So judge a shot in its
sequence, never alone, and don't assume a shot keeps its meaning when its neighbours change.

## Decide the beats before cutting

A cut goal's plan says, beat by beat, what the viewer feels and understands, and its pace:

```ts
cut({ aim: "Three TikTok ads for Choreo", cut: { brief: "brief.md", formats: ["9:16"], seconds: [15, 30], cuts: [
  { id: "choreo_itch_a_v1", beats: [
    { at: 0, feel: "the itch of a chore left undone", asl: 1.5 },
    { at: 8, feel: "panic as the list grows", tempo: "build" },
    { at: 14, feel: "relief", story: "the app does the reminding", tempo: "release" },
  ] },
] } })
```

Each beat's `feel` and `story` are your plan for the cut: what you build it to do, never a rule it's graded on. `asl`
(the beat's average shot length) and `tempo` (`build`: shots shorter as it goes, `release`: longer, `hold`: even) are
measured by the montage pack, when the brief switches it on (`packs: { montage: true }`).

## Murch's order: what to give up first

Walter Murch (In the Blink of an Eye) weighs a cut's reasons. The weights are his judgment, not measurements, so treat
them as an order, never as a score:

| Reason | Weight | How beiming-raea holds it |
|---|---|---|
| Emotion | 51% | each beat's `feel`, judged in sequence |
| Story | 23% | each beat's `story`, judged in sequence |
| Rhythm | 10% | each beat's `asl` and `tempo`; a cut on a word is the sound pack's |
| Eye trace | 7% | the focal point within 0.4 of the frame across a cut |
| The screen's plane | 5% | sideways motion not reversed across a cut |
| Its 3D space | 4% | where people are, kept across a cut (the critic's to see) |

Give up from the bottom: break spatial continuity before screen direction, screen direction before eye trace, eye trace
before rhythm, and never story or emotion for anything below them. A montage warning that keeps a higher reason is
fine to leave; say why in the cut's notes. One broken at most of a file's cuts is an error: a habit, not a choice.

## Eisenstein's methods of montage, as layers

| Method | What drives the cut | In beiming-raea |
|---|---|---|
| Metric | shot length, whatever's in it | `asl` and `tempo` per beat |
| Rhythmic | movement inside the frame | cut on motion; screen direction kept |
| Tonal | light, colour, texture: mood | no jump in brightness or warmth inside a beat |
| Overtonal | the three together | the whole cut, judged as it plays |
| Intellectual | two shots colliding into an idea | a beat's `story`, judged in sequence |

## The order to work in

1. Write each beat's `feel` and `story` first: Murch's top two carry three quarters of his weight.
2. Set each beat's pace (`asl`, `tempo`) for the build-ups and releases you want.
3. Cut on motion and match light across cuts inside a beat.
4. Fix eye trace, screen direction and tone where they don't cost a higher reason, and read the render's check.
