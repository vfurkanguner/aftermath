/*
 * The one icon component (design-system doc, "Icons"). It is the only module that imports
 * `@phosphor-icons/react` (token-check.test.ts enforces it). Each glyph is imported from its own
 * entry (`@phosphor-icons/react/<Name>`), so the bundle holds only the glyphs named below.
 */
import type { Ref } from "react";
import type { Icon as PhosphorIcon, IconProps as PhosphorProps } from "@phosphor-icons/react/lib";
import { ChalkboardSimpleIcon } from "@phosphor-icons/react/ChalkboardSimple";
import { DiamondIcon } from "@phosphor-icons/react/Diamond";
import { PaintBrushIcon } from "@phosphor-icons/react/PaintBrush";
import { RulerIcon } from "@phosphor-icons/react/Ruler";
import { SelectionAllIcon } from "@phosphor-icons/react/SelectionAll";
import { SwatchesIcon } from "@phosphor-icons/react/Swatches";
import { ColumnsIcon } from "@phosphor-icons/react/Columns";
import { SlidersHorizontalIcon } from "@phosphor-icons/react/SlidersHorizontal";
import { EyeSlashIcon } from "@phosphor-icons/react/EyeSlash";
import { CursorIcon } from "@phosphor-icons/react/Cursor";
import { LineSegmentIcon } from "@phosphor-icons/react/LineSegment";
import { FrameCornersIcon } from "@phosphor-icons/react/FrameCorners";
import { ArrowUpRightIcon } from "@phosphor-icons/react/ArrowUpRight";
import { TextTIcon } from "@phosphor-icons/react/TextT";
import { NoteIcon } from "@phosphor-icons/react/Note";
import { PencilIcon } from "@phosphor-icons/react/Pencil";
import { TableIcon } from "@phosphor-icons/react/Table";
import { StackSimpleIcon } from "@phosphor-icons/react/StackSimple";
import { AlarmIcon } from "@phosphor-icons/react/Alarm";
import { AppleLogoIcon } from "@phosphor-icons/react/AppleLogo";
import { ArchiveIcon } from "@phosphor-icons/react/Archive";
import { ArrowClockwiseIcon } from "@phosphor-icons/react/ArrowClockwise";
import { ArrowBendUpLeftIcon } from "@phosphor-icons/react/ArrowBendUpLeft";
import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react/ArrowCounterClockwise";
import { ArrowDownIcon } from "@phosphor-icons/react/ArrowDown";
import { ArrowElbowDownLeftIcon } from "@phosphor-icons/react/ArrowElbowDownLeft";
import { ArrowLeftIcon } from "@phosphor-icons/react/ArrowLeft";
import { ArrowLineDownIcon } from "@phosphor-icons/react/ArrowLineDown";
import { ArrowLineUpIcon } from "@phosphor-icons/react/ArrowLineUp";
import { ArrowRightIcon } from "@phosphor-icons/react/ArrowRight";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/ArrowSquareOut";
import { ArrowUUpLeftIcon } from "@phosphor-icons/react/ArrowUUpLeft";
import { ArrowUpIcon } from "@phosphor-icons/react/ArrowUp";
import { ArrowsClockwiseIcon } from "@phosphor-icons/react/ArrowsClockwise";
import { ArrowsInIcon } from "@phosphor-icons/react/ArrowsIn";
import { ArrowsLeftRightIcon } from "@phosphor-icons/react/ArrowsLeftRight";
import { ArrowsOutIcon } from "@phosphor-icons/react/ArrowsOut";
import { AtIcon } from "@phosphor-icons/react/At";
import { AsteriskIcon } from "@phosphor-icons/react/Asterisk";
import { BinocularsIcon } from "@phosphor-icons/react/Binoculars";
import { BookOpenTextIcon } from "@phosphor-icons/react/BookOpenText";
import { BrainIcon } from "@phosphor-icons/react/Brain";
import { BookmarkSimpleIcon } from "@phosphor-icons/react/BookmarkSimple";
import { BracketsCurlyIcon } from "@phosphor-icons/react/BracketsCurly";
import { BroadcastIcon } from "@phosphor-icons/react/Broadcast";
import { BugIcon } from "@phosphor-icons/react/Bug";
import { BuildingsIcon } from "@phosphor-icons/react/Buildings";
import { CalendarDotsIcon } from "@phosphor-icons/react/CalendarDots";
import { BroomIcon } from "@phosphor-icons/react/Broom";
import { CardsIcon } from "@phosphor-icons/react/Cards";
import { CellSignalHighIcon } from "@phosphor-icons/react/CellSignalHigh";
import { CellSignalLowIcon } from "@phosphor-icons/react/CellSignalLow";
import { CellSignalMediumIcon } from "@phosphor-icons/react/CellSignalMedium";
import { CellSignalNoneIcon } from "@phosphor-icons/react/CellSignalNone";
import { CaretDownIcon } from "@phosphor-icons/react/CaretDown";
import { CaretUpDownIcon } from "@phosphor-icons/react/CaretUpDown";
import { CaretLeftIcon } from "@phosphor-icons/react/CaretLeft";
import { CaretRightIcon } from "@phosphor-icons/react/CaretRight";
import { CaretUpIcon } from "@phosphor-icons/react/CaretUp";
import { CellTowerIcon } from "@phosphor-icons/react/CellTower";
import { ChartBarIcon } from "@phosphor-icons/react/ChartBar";
import { ChatCenteredTextIcon } from "@phosphor-icons/react/ChatCenteredText";
import { ChatIcon } from "@phosphor-icons/react/Chat";
import { ChatCircleIcon } from "@phosphor-icons/react/ChatCircle";
import { CheckIcon } from "@phosphor-icons/react/Check";
import { PlugsIcon } from "@phosphor-icons/react/Plugs";
import { ChatTextIcon } from "@phosphor-icons/react/ChatText";
import { CheckCircleIcon } from "@phosphor-icons/react/CheckCircle";
import { CircleIcon } from "@phosphor-icons/react/Circle";
import { CircleDashedIcon } from "@phosphor-icons/react/CircleDashed";
import { CircleHalfIcon } from "@phosphor-icons/react/CircleHalf";
import { CircleNotchIcon } from "@phosphor-icons/react/CircleNotch";
import { ClipboardTextIcon } from "@phosphor-icons/react/ClipboardText";
import { ClockIcon } from "@phosphor-icons/react/Clock";
import { ClockCounterClockwiseIcon } from "@phosphor-icons/react/ClockCounterClockwise";
import { ClockCountdownIcon } from "@phosphor-icons/react/ClockCountdown";
import { CloudIcon } from "@phosphor-icons/react/Cloud";
import { CloudArrowUpIcon } from "@phosphor-icons/react/CloudArrowUp";
import { CloudSlashIcon } from "@phosphor-icons/react/CloudSlash";
import { CodeIcon } from "@phosphor-icons/react/Code";
import { CoffeeIcon } from "@phosphor-icons/react/Coffee";
import { CopyIcon } from "@phosphor-icons/react/Copy";
import { CpuIcon } from "@phosphor-icons/react/Cpu";
import { CrosshairIcon } from "@phosphor-icons/react/Crosshair";
import { DeviceMobileIcon } from "@phosphor-icons/react/DeviceMobile";
import { DevicesIcon } from "@phosphor-icons/react/Devices";
import { FunnelIcon } from "@phosphor-icons/react/Funnel";
import { FunnelSimpleIcon } from "@phosphor-icons/react/FunnelSimple";
import { BellIcon } from "@phosphor-icons/react/Bell";
import { PuzzlePieceIcon } from "@phosphor-icons/react/PuzzlePiece";
import { FigmaLogoIcon } from "@phosphor-icons/react/FigmaLogo";
import { DotsThreeIcon } from "@phosphor-icons/react/DotsThree";
import { DownloadSimpleIcon } from "@phosphor-icons/react/DownloadSimple";
import { EraserIcon } from "@phosphor-icons/react/Eraser";
import { EyeIcon } from "@phosphor-icons/react/Eye";
import { FileIcon } from "@phosphor-icons/react/File";
import { FileCodeIcon } from "@phosphor-icons/react/FileCode";
import { FileImageIcon } from "@phosphor-icons/react/FileImage";
import { FileIniIcon } from "@phosphor-icons/react/FileIni";
import { FileLockIcon } from "@phosphor-icons/react/FileLock";
import { FilePlusIcon } from "@phosphor-icons/react/FilePlus";
import { FileTextIcon } from "@phosphor-icons/react/FileText";
import { FileVideoIcon } from "@phosphor-icons/react/FileVideo";
import { FilePdfIcon } from "@phosphor-icons/react/FilePdf";
import { BezierCurveIcon } from "@phosphor-icons/react/BezierCurve";
import { FileZipIcon } from "@phosphor-icons/react/FileZip";
import { FilmStripIcon } from "@phosphor-icons/react/FilmStrip";
import { FlaskIcon } from "@phosphor-icons/react/Flask";
import { FolderIcon } from "@phosphor-icons/react/Folder";
import { FolderDashedIcon } from "@phosphor-icons/react/FolderDashed";
import { FolderLockIcon } from "@phosphor-icons/react/FolderLock";
import { FoldersIcon } from "@phosphor-icons/react/Folders";
import { FolderOpenIcon } from "@phosphor-icons/react/FolderOpen";
import { FolderPlusIcon } from "@phosphor-icons/react/FolderPlus";
import { GaugeIcon } from "@phosphor-icons/react/Gauge";
import { GithubLogoIcon } from "@phosphor-icons/react/GithubLogo";
import { GearIcon } from "@phosphor-icons/react/Gear";
import { GitBranchIcon } from "@phosphor-icons/react/GitBranch";
import { GitCommitIcon } from "@phosphor-icons/react/GitCommit";
import { GitDiffIcon } from "@phosphor-icons/react/GitDiff";
import { GitForkIcon } from "@phosphor-icons/react/GitFork";
import { GitMergeIcon } from "@phosphor-icons/react/GitMerge";
import { GitPullRequestIcon } from "@phosphor-icons/react/GitPullRequest";
import { GlobeIcon } from "@phosphor-icons/react/Globe";
import { HandIcon } from "@phosphor-icons/react/Hand";
import { ImageIcon } from "@phosphor-icons/react/Image";
import { ImageSquareIcon } from "@phosphor-icons/react/ImageSquare";
import { InfoIcon } from "@phosphor-icons/react/Info";
import { KanbanIcon } from "@phosphor-icons/react/Kanban";
import { TreeStructureIcon } from "@phosphor-icons/react/TreeStructure";
import { EnvelopeSimpleIcon } from "@phosphor-icons/react/EnvelopeSimple";
import { KeyIcon } from "@phosphor-icons/react/Key";
import { KeyboardIcon } from "@phosphor-icons/react/Keyboard";
import { MemoryIcon } from "@phosphor-icons/react/Memory";
import { HardDriveIcon } from "@phosphor-icons/react/HardDrive";
import { LaptopIcon } from "@phosphor-icons/react/Laptop";
import { LightbulbIcon } from "@phosphor-icons/react/Lightbulb";
import { LightningIcon } from "@phosphor-icons/react/Lightning";
import { LinkIcon } from "@phosphor-icons/react/Link";
import { LinkSimpleIcon } from "@phosphor-icons/react/LinkSimple";
import { ListChecksIcon } from "@phosphor-icons/react/ListChecks";
import { TargetIcon } from "@phosphor-icons/react/Target";
import { ListNumbersIcon } from "@phosphor-icons/react/ListNumbers";
import { ListPlusIcon } from "@phosphor-icons/react/ListPlus";
import { LockIcon } from "@phosphor-icons/react/Lock";
import { LockOpenIcon } from "@phosphor-icons/react/LockOpen";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/MagnifyingGlass";
import { MicrophoneIcon } from "@phosphor-icons/react/Microphone";
import { MicrophoneSlashIcon } from "@phosphor-icons/react/MicrophoneSlash";
import { WaveformIcon } from "@phosphor-icons/react/Waveform";
import { MinusIcon } from "@phosphor-icons/react/Minus";
import { MinusCircleIcon } from "@phosphor-icons/react/MinusCircle";
import { MonitorIcon } from "@phosphor-icons/react/Monitor";
import { HardDrivesIcon } from "@phosphor-icons/react/HardDrives";
import { CloudMoonIcon } from "@phosphor-icons/react/CloudMoon";
import { MoonIcon } from "@phosphor-icons/react/Moon";
import { MoonStarsIcon } from "@phosphor-icons/react/MoonStars";
import { NotePencilIcon } from "@phosphor-icons/react/NotePencil";
import { CursorClickIcon } from "@phosphor-icons/react/CursorClick";
import { PaletteIcon } from "@phosphor-icons/react/Palette";
import { PaperPlaneRightIcon } from "@phosphor-icons/react/PaperPlaneRight";
import { PaperPlaneTiltIcon } from "@phosphor-icons/react/PaperPlaneTilt";
import { PaperclipIcon } from "@phosphor-icons/react/Paperclip";
import { PauseIcon } from "@phosphor-icons/react/Pause";
import { PauseCircleIcon } from "@phosphor-icons/react/PauseCircle";
import { PencilLineIcon } from "@phosphor-icons/react/PencilLine";
import { PencilSimpleIcon } from "@phosphor-icons/react/PencilSimple";
import { PencilSimpleLineIcon } from "@phosphor-icons/react/PencilSimpleLine";
import { PlayIcon } from "@phosphor-icons/react/Play";
import { PlugIcon } from "@phosphor-icons/react/Plug";
import { PlusIcon } from "@phosphor-icons/react/Plus";
import { PowerIcon } from "@phosphor-icons/react/Power";
import { ProhibitIcon } from "@phosphor-icons/react/Prohibit";
import { PulseIcon } from "@phosphor-icons/react/Pulse";
import { PushPinIcon } from "@phosphor-icons/react/PushPin";
import { PushPinSlashIcon } from "@phosphor-icons/react/PushPinSlash";
import { QuotesIcon } from "@phosphor-icons/react/Quotes";
import { RobotIcon } from "@phosphor-icons/react/Robot";
import { RowsIcon } from "@phosphor-icons/react/Rows";
import { ShieldCheckIcon } from "@phosphor-icons/react/ShieldCheck";
import { ShieldWarningIcon } from "@phosphor-icons/react/ShieldWarning";
import { SidebarSimpleIcon } from "@phosphor-icons/react/SidebarSimple";
import { SkipForwardIcon } from "@phosphor-icons/react/SkipForward";
import { SirenIcon } from "@phosphor-icons/react/Siren";
import { SparkleIcon } from "@phosphor-icons/react/Sparkle";
import { SquareIcon } from "@phosphor-icons/react/Square";
import { SquareHalfIcon } from "@phosphor-icons/react/SquareHalf";
import { SquareHalfBottomIcon } from "@phosphor-icons/react/SquareHalfBottom";
import { StackIcon } from "@phosphor-icons/react/Stack";
import { SunHorizonIcon } from "@phosphor-icons/react/SunHorizon";
import { StopIcon } from "@phosphor-icons/react/Stop";
import { HashIcon } from "@phosphor-icons/react/Hash";
import { SlackLogoIcon } from "@phosphor-icons/react/SlackLogo";
import { WebhooksLogoIcon } from "@phosphor-icons/react/WebhooksLogo";
import { TagIcon } from "@phosphor-icons/react/Tag";
import { TerminalIcon } from "@phosphor-icons/react/Terminal";
import { TerminalWindowIcon } from "@phosphor-icons/react/TerminalWindow";
import { TrashIcon } from "@phosphor-icons/react/Trash";
import { TrayIcon } from "@phosphor-icons/react/Tray";
import { UserIcon } from "@phosphor-icons/react/User";
import { UserMinusIcon } from "@phosphor-icons/react/UserMinus";
import { UserPlusIcon } from "@phosphor-icons/react/UserPlus";
import { UsersIcon } from "@phosphor-icons/react/Users";
import { WarningIcon } from "@phosphor-icons/react/Warning";
import { WarningCircleIcon } from "@phosphor-icons/react/WarningCircle";
import { WarningOctagonIcon } from "@phosphor-icons/react/WarningOctagon";
import { WrenchIcon } from "@phosphor-icons/react/Wrench";
import { XIcon } from "@phosphor-icons/react/X";
import { BrowsersIcon } from "@phosphor-icons/react/Browsers";
import { XCircleIcon } from "@phosphor-icons/react/XCircle";
import { cn } from "@/lib/utils";
import { type IconName } from "./icon-names";
import { type IconWeightName } from "./icon-weights";

export { ICON_NAMES, isIconName, type IconName } from "./icon-names";

/** Semantic name → Phosphor glyph. The names are the iPhone app's too (design-system doc). */
export const GLYPHS: Readonly<Record<IconName, PhosphorIcon>> = {
  approve: CheckIcon,
  deny: XIcon,
  branch: GitBranchIcon,
  board: KanbanIcon,
  card: CardsIcon,
  terminal: TerminalWindowIcon,
  chat: ChatIcon,
  // A comment count (UI v3 Git page: `ph-chat-circle`).
  chatCircle: ChatCircleIcon,
  // Comments on changed lines.
  lineComment: ChatTextIcon,
  unplugged: PlugsIcon,
  worktrees: TreeStructureIcon,
  issue: CircleDashedIcon,
  slack: SlackLogoIcon,
  webhook: WebhooksLogoIcon,
  channel: HashIcon,
  settings: GearIcon,
  usage: ChartBarIcon,
  scheduled: CalendarDotsIcon,
  fromTerminal: TerminalIcon,
  sourceControl: GitDiffIcon,
  merge: GitMergeIcon,
  review: EyeIcon,
  test: FlaskIcon,
  inbox: TrayIcon,
  backlog: TrayIcon,
  todo: CircleDashedIcon,
  inProgress: CircleHalfIcon,
  done: CheckCircleIcon,
  warning: WarningIcon,
  danger: WarningOctagonIcon,
  info: InfoIcon,
  success: CheckCircleIcon,
  running: CircleNotchIcon,
  failed: XCircleIcon,
  skipped: MinusCircleIcon,
  cancelled: ProhibitIcon,
  error: WarningCircleIcon,
  agent: RobotIcon,
  account: UserIcon,
  accountAdd: UserPlusIcon,
  accountRemove: UserMinusIcon,
  accounts: UsersIcon,
  phone: DeviceMobileIcon,
  remote: CellTowerIcon,
  worktree: GitForkIcon,
  dependency: LinkSimpleIcon,
  lock: LockIcon,
  unlock: LockOpenIcon,
  archive: ArchiveIcon,
  followUps: ListChecksIcon,
  tasks: ListChecksIcon,
  goal: TargetIcon,
  history: ClockCounterClockwiseIcon,
  note: NotePencilIcon,
  plan: ClipboardTextIcon,
  ask: HandIcon,
  auto: LightningIcon,
  trusted: ShieldCheckIcon,
  unsafe: ShieldWarningIcon,
  approveFolder: FolderOpenIcon,
  tip: LightbulbIcon,

  add: PlusIcon,
  close: XIcon,
  check: CheckIcon,
  minus: MinusIcon,
  edit: PencilSimpleIcon,
  rename: PencilSimpleLineIcon,
  delete: TrashIcon,
  copy: CopyIcon,
  link: LinkIcon,
  duplicate: StackIcon,
  search: MagnifyingGlassIcon,
  noResults: BinocularsIcon,
  send: PaperPlaneTiltIcon,
  sendNow: PaperPlaneRightIcon,
  enter: ArrowElbowDownLeftIcon,
  play: PlayIcon,
  pause: PauseIcon,
  stop: StopIcon,
  skip: SkipForwardIcon,
  refresh: ArrowsClockwiseIcon,
  reload: ArrowClockwiseIcon,
  retry: ArrowClockwiseIcon,
  undo: ArrowCounterClockwiseIcon,
  discard: ArrowUUpLeftIcon,
  reply: ArrowBendUpLeftIcon,
  mention: AtIcon,
  download: DownloadSimpleIcon,
  pull: ArrowLineDownIcon,
  push: ArrowLineUpIcon,
  publish: CloudArrowUpIcon,
  external: ArrowSquareOutIcon,
  attach: PaperclipIcon,
  addImage: ImageSquareIcon,
  mic: MicrophoneIcon,
  micOff: MicrophoneSlashIcon,
  waveform: WaveformIcon,
  pin: PushPinIcon,
  unpin: PushPinSlashIcon,
  clear: EraserIcon,
  move: ArrowsLeftRightIcon,
  locate: CrosshairIcon,
  maximize: ArrowsOutIcon,
  minimize: ArrowsInIcon,
  more: DotsThreeIcon,
  power: PowerIcon,
  compose: NotePencilIcon,
  queue: ListNumbersIcon,
  queueAdd: ListPlusIcon,
  ai: SparkleIcon,
  commit: GitCommitIcon,
  newBranch: GitBranchIcon,
  pullRequest: GitPullRequestIcon,
  newPullRequest: GitPullRequestIcon,
  diff: GitDiffIcon,
  tag: TagIcon,
  cloud: CloudIcon,
  cloudMoon: CloudMoonIcon,
  cloudOff: CloudSlashIcon,
  preview: EyeIcon,
  // What an agent made to look at (the Artifacts tab, the chat's artifact card).
  artifact: BrowsersIcon,
  // A design: an artifact that is a canvas of screens.
  design: PaletteIcon,
  select: CursorClickIcon,
  layers: StackSimpleIcon,
  tweaks: SlidersHorizontalIcon,
  properties: PaintBrushIcon,
  group: SelectionAllIcon,
  rulers: RulerIcon,
  columns: ColumnsIcon,
  system: SwatchesIcon,
  show: EyeIcon,
  hide: EyeSlashIcon,
  cursor: CursorIcon,
  table: TableIcon,
  whiteboard: ChalkboardSimpleIcon,
  shapeBox: SquareIcon,
  shapeEllipse: CircleIcon,
  shapeDiamond: DiamondIcon,
  shapeText: TextTIcon,
  shapeLine: LineSegmentIcon,
  shapeArrow: ArrowUpRightIcon,
  shapeNote: NoteIcon,
  shapePen: PencilIcon,
  shapeFrame: FrameCornersIcon,
  bookmark: BookmarkSimpleIcon,
  docs: BookOpenTextIcon,
  keepAwake: CoffeeIcon,
  sleep: MoonIcon,
  asleep: MoonStarsIcon,
  wake: SunHorizonIcon,
  hoursOut: ClockCountdownIcon,
  runsPaused: PauseCircleIcon,
  runs: ListChecksIcon,
  important: ChatCenteredTextIcon,
  theme: PaletteIcon,
  alarm: AlarmIcon,
  clock: ClockIcon,
  filter: FunnelIcon,
  viewOptions: FunnelSimpleIcon,

  chevronDown: CaretDownIcon,
  chevronUpDown: CaretUpDownIcon,
  chevronUp: CaretUpIcon,
  chevronLeft: CaretLeftIcon,
  chevronRight: CaretRightIcon,
  arrowDown: ArrowDownIcon,
  arrowUp: ArrowUpIcon,
  arrowLeft: ArrowLeftIcon,
  arrowRight: ArrowRightIcon,
  sidebar: SidebarSimpleIcon,
  sidePanel: SquareHalfIcon,
  bottomPanel: SquareHalfBottomIcon,
  bottomPanelClose: SquareHalfBottomIcon,
  splitRight: ColumnsIcon,
  splitDown: RowsIcon,
  overview: SquareIcon,
  dot: CircleIcon,
  spinner: CircleNotchIcon,

  folder: FolderIcon,
  folderOpen: FolderOpenIcon,
  folderAdd: FolderPlusIcon,
  folderLock: FolderLockIcon,
  folderMissing: FolderDashedIcon,
  repos: FoldersIcon,
  file: FileIcon,
  fileText: FileTextIcon,
  audit: LinkIcon,
  fileCode: FileCodeIcon,
  fileData: BracketsCurlyIcon,
  fileConfig: FileIniIcon,
  fileImage: FileImageIcon,
  fileVideo: FileVideoIcon,
  filePdf: FilePdfIcon,
  fileZip: FileZipIcon,
  vector: BezierCurveIcon,
  fileLock: FileLockIcon,
  fileAdd: FilePlusIcon,
  fileEdit: PencilLineIcon,
  image: ImageIcon,
  video: FilmStripIcon,
  code: CodeIcon,
  web: GlobeIcon,
  bug: BugIcon,
  organization: BuildingsIcon,
  tool: WrenchIcon,
  thought: BrainIcon,
  priorityUrgent: SirenIcon,
  priorityHigh: CellSignalHighIcon,
  priorityMedium: CellSignalMediumIcon,
  priorityLow: CellSignalLowIcon,
  priorityNone: CellSignalNoneIcon,
  feature: SparkleIcon,
  chore: BroomIcon,
  mcp: PlugIcon,
  // The status bar's Ports (2026-12-15): the owner asked for the plug, as Orca shows it.
  ports: PlugIcon,
  stream: BroadcastIcon,
  computer: LaptopIcon,
  monitor: MonitorIcon,
  server: HardDrivesIcon,
  devices: DevicesIcon,
  key: KeyIcon,
  turn: QuotesIcon,
  claude: AsteriskIcon,
  model: CpuIcon,
  activity: PulseIcon,
  quota: GaugeIcon,
  apple: AppleLogoIcon,
  mail: EnvelopeSimpleIcon,
  github: GithubLogoIcon,
  allProjects: TrayIcon,
  notifications: BellIcon,
  skills: LightningIcon,
  plugins: PuzzlePieceIcon,
  figma: FigmaLogoIcon,
  keyboard: KeyboardIcon,
  memory: MemoryIcon,
  disk: HardDriveIcon,
};

/**
 * The three icon sizes (`--icon-sm|md|lg`: 14, 16, 20 px), or `auto`: no size class, so the
 * parent (`[&_svg]:size-4`) or the caller's `className` sets it (24 px when nothing does).
 */
export type IconSize = "sm" | "md" | "lg" | "auto";

const SIZE: Record<Exclude<IconSize, "auto">, string> = {
  sm: "size-icon-sm",
  md: "size-icon-md",
  lg: "size-icon-lg",
};

/** The width/height attributes behind the class (what shows if no CSS applies). */
const PX: Record<IconSize, number> = { sm: 14, md: 16, lg: 20, auto: 24 };

/**
 * One weight per role: `regular` (default), `fill` for a selected/active state, `duotone` for
 * empty-state illustrations. The build keeps only these three (`icon-weights.ts`).
 */
export type IconTone = IconWeightName;

export type IconProps = Omit<PhosphorProps, "size" | "weight" | "ref"> & {
  readonly ref?: Ref<SVGSVGElement>;
  readonly name: IconName;
  readonly size?: IconSize;
  readonly weight?: IconTone;
  /** Makes the icon an image with this name; without it the icon is decorative (`aria-hidden`). */
  readonly label?: string;
};

/**
 * `<Icon name="branch" size="md" />`: a semantic icon at one of the theme's sizes, drawn with
 * Phosphor. Decorative unless it gets a `label` (or an `aria-label`, as Lucide's did).
 */
function Icon({ name, size = "md", weight = "regular", label, className, "aria-label": ariaLabel, ...props }: IconProps) {
  const Glyph = GLYPHS[name];
  const named = label ?? ariaLabel;
  return (
    <Glyph
      data-slot="icon"
      data-icon={name}
      data-size={size}
      aria-hidden={named === undefined ? true : undefined}
      aria-label={named}
      role={named === undefined ? undefined : "img"}
      {...props}
      size={PX[size]}
      weight={weight}
      className={cn("shrink-0", size === "auto" ? undefined : SIZE[size], className)}
    />
  );
}

export { Icon };
