export const ICON_PATHS = {
  all: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6",
  edit: "M13 6l5 5M4 15 16 3l5 5-12 12-6 1Z",
  term: "M2 4h20v16H2zM6 9l3 3-3 3m6 0h5",
  max: "M4 10V4h6M14 4h6v6m0 4v6h-6M4 14v6h6",
  min: "M10 4v6H4m10-6v6h6m-6 10v-6h6M4 14h6v6",
  jump: "M13 4h7v7M20 4 10 14M9 5H4v15h15v-5",
  single: "M3 4h18v16H3Z",
  split: "M3 4h18v16H3ZM12 4v16",
  grid: "M3 4h18v16H3ZM12 4v16M3 12h18",
  side: "M3 4h18v16H3ZM9 4v16",
  cube: "M12 2 3 7v10l9 5 9-5V7L12 2ZM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5",
  chart: "M3 4v16h18M6 15l5-6 4 3 6-8",
  home: "M3 10l9-8 9 8v11h-7v-7h-4v7H3Z",
  wave: "M2 12h3l2-6 4 14 3-17 3 13 2-4h3",
  inbox: "M3 13l3-9h12l3 9v7H3ZM3 13h5l2 3h4l2-3h5",
  team: "M15 20v-1a6 5 0 0 0-12 0v1M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM17 4q5 3 0 6M18 14q4 1 3 6",
  plus: "M5 12h14M12 5v14",
  next: "m9 6 6 6-6 6",
  down: "m6 9 6 6 6-6",
  lead: "M12 2l9 5v10l-9 5-9-5V7ZM12 7l4 9-4-2-4 2Z",
  code: "m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16",
  design: "m4 15 12-12 5 5L9 20l-6 1ZM13 6l5 5",
  review: "M12 2 3 6v6q0 6 9 10 9-4 9-10V6ZM8 12l3 3 5-6",
  question:
    "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM9 9a3 3 0 1 1 4 3q-1 .4-1 2M12 17h.01",
  send: "M12 20V4m-7 7 7-7 7 7",
  close: "M5 5l14 14M5 19 19 5",
  menu: "M3 5h18M3 12h18M3 19h18",
  reset: "M3 11a9 9 0 1 1 2 7M3 4v7h7",
  done: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM7 12l4 4 6-8",
  working: "M12 2a10 10 0 1 0 10 10M12 7v5l3 2M17 3l.1.1M21 7l.1.1",
  queued: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0Z",
  folder: "M2 5h8l2 3h10v12H2Z",
  folderMove: "M2 5h8l2 3h10v12H2ZM10 14h6m-3-3 3 3-3 3",
  pause: "M8 5v14M16 5v14",
  play: "M7 5l12 7-12 7Z",
  grip: "M9 6h.01M9 12h.01M9 18h.01M15 6h.01M15 12h.01M15 18h.01",
  bucket: "M5 10h14l-1.5 9h-11ZM4 10h16M8 10V7a4 4 0 0 1 8 0v3",
  clipboard: "M9 4h6v3H9ZM9 5H6v15h12V5h-3",
  copy: "M9 9h11v11H9ZM5 15H4V4h11v1",
  tools: "M4 6h16M4 12h16M4 18h16M9 4v4M15 10v4M11 16v4",
  gauge: "M4 17a8 8 0 1 1 16 0M12 17l4-5M12 9v1M6.5 12l.9.6M17.5 12l-.9.6",
  trash: "M3 6h18M8 6V4h8v2m-1 0v14H9V6",
  person:
    "M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21a8 7 0 0 1 16 0",
} as const;

export type IconName = keyof typeof ICON_PATHS;

export function Icon({
  name,
  className = "",
}: {
  name: IconName;
  className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

export function Logo() {
  return (
    <svg aria-hidden="true" viewBox="0 0 28 28" fill="currentColor">
      <path d="M1 21 10 4h5L6 21zM9 21l9-17h5l-9 17zM17 21l5-9 5 9z" />
    </svg>
  );
}
