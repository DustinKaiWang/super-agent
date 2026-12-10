import { useId } from 'react';

interface BrandLogoProps {
  size?: number;
  className?: string;
  title?: string;
}

/**
 * Inline Super Agent brand mark (Pelican badge emblem).
 * Rendered as inline SVG so it never depends on a static asset request.
 * Gradient ids are suffixed with a per-instance React id to keep multiple
 * rendered logos from colliding on the same `#id` reference.
 */
export function BrandLogo({ size = 24, className, title = 'Super Agent' }: BrandLogoProps) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const badgeBgId = `sa-badge-bg-${uid}`;
  const birdGradId = `sa-bird-grad-${uid}`;
  const beakPouchGradId = `sa-beak-pouch-${uid}`;
  const sparkGradId = `sa-spark-${uid}`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 512 512"
      width={size}
      height={size}
      fill="none"
      role="img"
      aria-label={title}
      className={className}
    >
      <defs>
        {/* Rounded emblem backdrop gradient */}
        <linearGradient id={badgeBgId} x1="56" y1="56" x2="456" y2="456" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1E1B4B" />
          <stop offset="55%" stopColor="#0F172A" />
          <stop offset="100%" stopColor="#0C4A6E" />
        </linearGradient>

        {/* Pelican silhouette crisp gradient */}
        <linearGradient id={birdGradId} x1="120" y1="120" x2="340" y2="390" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#E0F2FE" />
        </linearGradient>

        {/* Vibrant pelican beak & pouch gradient */}
        <linearGradient id={beakPouchGradId} x1="230" y1="148" x2="424" y2="296" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FBBF24" />
          <stop offset="55%" stopColor="#F97316" />
          <stop offset="100%" stopColor="#EA580C" />
        </linearGradient>

        {/* Operator spark accent */}
        <linearGradient id={sparkGradId} x1="310" y1="210" x2="390" y2="270" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#818CF8" />
        </linearGradient>
      </defs>

      {/* Modern Squircle App-Icon Container */}
      <rect x="44" y="44" width="424" height="424" rx="108" fill={`url(#${badgeBgId})`} />
      <rect x="48" y="48" width="416" height="416" rx="104" stroke="#38BDF8" strokeOpacity="0.22" strokeWidth="4" />

      {/* Pelican Pouch (bold, unmistakable rounded scoop) */}
      <path
        d="M 232 192 L 404 198 C 394 258, 344 298, 278 292 C 244 289, 222 266, 218 232 Z"
        fill={`url(#${beakPouchGradId})`}
      />

      {/* Upper Beak (clean straight bill with tiny hooked tip) */}
      <path
        d="M 226 152 C 278 152, 356 168, 408 186 C 414 188, 415 196, 408 202 C 405 205, 399 204, 396 198 L 228 194 Z"
        fill="#FDE047"
      />

      {/* Minimalist Pelican Head, Neck & Swept Wing Body */}
      <path
        d="M 206 136 C 232 136, 248 152, 248 176 C 248 198, 236 218, 232 238 C 228 260, 250 288, 268 312 C 288 338, 282 376, 250 394 C 212 414, 148 408, 114 374 C 102 362, 96 348, 94 338 C 110 338, 126 328, 134 312 C 128 272, 140 226, 160 192 C 166 180, 166 170, 160 162 L 148 154 C 166 148, 180 136, 206 136 Z"
        fill={`url(#${birdGradId})`}
      />

      {/* Clean geometric wing cutout accent */}
      <path
        d="M 220 296 C 186 298, 152 318, 130 348 C 166 346, 204 332, 232 312 Z"
        fill="#38BDF8"
        opacity="0.85"
      />

      {/* Eye */}
      <circle cx="212" cy="172" r="9.5" fill="#0F172A" />
      <circle cx="215" cy="169" r="3" fill="#FFFFFF" />

      {/* Three subtle Operator dots orbiting cleanly above the beak */}
      <circle cx="298" cy="126" r="10" fill="#38BDF8" />
      <circle cx="338" cy="136" r="8" fill="#818CF8" />
      <circle cx="372" cy="150" r="6.5" fill="#34D399" />
    </svg>
  );
}
