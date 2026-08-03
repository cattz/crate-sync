export type SortDir = "asc" | "desc";

interface SortHeaderProps<K extends string> {
  label: string;
  sortKey: K;
  active: boolean;
  direction: SortDir;
  onSort: (key: K) => void;
  className?: string;
}

/** Clickable `<th>` that toggles sort direction and shows a ▲/▼ indicator when active. */
export function SortHeader<K extends string>({
  label,
  sortKey,
  active,
  direction,
  onSort,
  className,
}: SortHeaderProps<K>) {
  return (
    <th
      className={className}
      onClick={() => onSort(sortKey)}
      style={{ cursor: "pointer", userSelect: "none" }}
    >
      {label} {active ? (direction === "asc" ? "▲" : "▼") : ""}
    </th>
  );
}
