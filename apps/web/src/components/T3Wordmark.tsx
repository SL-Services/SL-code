import type { SVGProps } from "react";

/** The SL Code mark, drawn as strokes so it follows `currentColor` at any size. */
export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 100 60" xmlns="http://www.w3.org/2000/svg">
      <g fill="none" stroke="currentColor" strokeWidth="10">
        <path d="M46 13C38 6 14 6 14 20C14 33 46 26 46 41C46 54 20 54 10 46" />
        <path d="M64 4V50H94" strokeLinejoin="miter" />
      </g>
    </svg>
  );
}
