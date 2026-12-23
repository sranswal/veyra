interface VeyraMarkProps {
  size?: number;
}

/**
 * Custom geometric vermilion routing mark matching docs/study.html.
 */
export function VeyraMark({ size = 26 }: VeyraMarkProps) {
  const height = Math.round((size * 26) / 28);
  return (
    <svg
      width={size}
      height={height}
      viewBox="0 0 28 26"
      aria-hidden="true"
      focusable="false"
      style={{ display: "block", flexShrink: 0 }}
    >
      <path
        fill="#AD371B"
        d="M0 2h7l7 14 7-14h7L16 25h-4zM11 2h6l-3 6z"
      />
    </svg>
  );
}
