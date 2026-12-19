// beiming-r3d/playable: what a game written for a playable ad uses (docs/playables.feature PA3). The same TSX renders as a
// video ad with `beiming-r3d render` (where install() does nothing) and exports as a playable with `beiming-r3d playable`.
export { install, end, isEnded, network, storeUrl, onAdEvent, type Network, type StoreLinks } from "./network";
export { EndCard, InstallButton, type EndCardProps, type InstallButtonProps } from "./cards";
