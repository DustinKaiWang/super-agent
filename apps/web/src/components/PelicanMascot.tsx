import { useId } from 'react';

export type PelicanMascotState = 'idle' | 'focus' | 'working';

interface PelicanMascotProps {
  /** Pure-CSS visual state: idle glow / focus brightening / working dot pulse. */
  state?: PelicanMascotState;
  /** Smoothly faded out (e.g. empty conversation shows the centered hero instead). */
  hidden?: boolean;
}

/**
 * Frameless perched pelican mascot riding the composer capsule's top-right edge.
 * Reuses the new brand pelican artwork and palette (white feathers -> #E0F2FE,
 * golden-orange beak #FDE047/#F97316, sky-blue wing #38BDF8, dark eye with
 * highlight, three Operator dots #38BDF8/#818CF8/#34D399) without the badge
 * backdrop. Gradient ids are isolated per instance via useId() so multiple
 * mascots never collide on the same `#id` reference.
 */
export function PelicanMascot({ state = 'idle', hidden = false }: PelicanMascotProps) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const birdGradId = `pm-bird-${uid}`;
  const beakGradId = `pm-beak-${uid}`;

  return (
    <svg
      className={`pelican-mascot ${hidden ? 'is-hidden' : ''}`}
      data-state={state}
      viewBox="74 112 350 304"
      width={48}
      height={36}
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        {/* White feather gradient */}
        <linearGradient id={birdGradId} x1="120" y1="120" x2="340" y2="390" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#E0F2FE" />
        </linearGradient>

        {/* Golden-orange beak & pouch gradient */}
        <linearGradient id={beakGradId} x1="230" y1="148" x2="424" y2="296" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FDE047" />
          <stop offset="100%" stopColor="#F97316" />
        </linearGradient>
      </defs>

      {/* Beak pouch */}
      <path
        d="M 232 192 L 404 198 C 394 258, 344 298, 278 292 C 244 289, 222 266, 218 232 Z"
        fill={`url(#${beakGradId})`}
      />

      {/* Upper beak */}
      <path
        d="M 226 152 C 278 152, 356 168, 408 186 C 414 188, 415 196, 408 202 C 405 205, 399 204, 396 198 L 228 194 Z"
        fill="#FDE047"
      />

      {/* Head, neck & swept wing body */}
      <path
        d="M 206 136 C 232 136, 248 152, 248 176 C 248 198, 236 218, 232 238 C 228 260, 250 288, 268 312 C 288 338, 282 376, 250 394 C 212 414, 148 408, 114 374 C 102 362, 96 348, 94 338 C 110 338, 126 328, 134 312 C 128 272, 140 226, 160 192 C 166 180, 166 170, 160 162 L 148 154 C 166 148, 180 136, 206 136 Z"
        fill={`url(#${birdGradId})`}
      />

      {/* Sky-blue wing accent */}
      <path
        d="M 220 296 C 186 298, 152 318, 130 348 C 166 346, 204 332, 232 312 Z"
        fill="#38BDF8"
        opacity="0.85"
      />

      {/* Dark eye with highlight */}
      <circle cx="212" cy="172" r="9.5" fill="#0F172A" />
      <circle cx="215" cy="169" r="3" fill="#FFFFFF" />

      {/* Three Operator dots above the beak (animated via CSS by state) */}
      <circle className="pelican-dot pm-dot-1" cx="298" cy="126" r="10" fill="#38BDF8" />
      <circle className="pelican-dot pm-dot-2" cx="338" cy="136" r="8" fill="#818CF8" />
      <circle className="pelican-dot pm-dot-3" cx="372" cy="150" r="6.5" fill="#34D399" />
    </svg>
  );
}
