import { useId } from 'react';

export type PelicanMascotState = 'idle' | 'focus' | 'working';

interface PerchedPelicanMascotProps {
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
export function PerchedPelicanMascot({ state = 'idle', hidden = false }: PerchedPelicanMascotProps) {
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

interface PelicanMascotProps {
  /** Rendered pixel size (square). */
  size?: number;
  className?: string;
}

/**
 * Frameless, warm and minimal flat-illustration pelican avatar (no square
 * background) — a friendly "personal assistant" companion, clearly distinct from
 * the deep-blue framed BrandLogo. Cream feathers (#FFFFFF -> #FEF3C7) with a
 * soft cyan hairline stroke, an amber-orange pouch (#FCD34D -> #FB923C -> #EA580C),
 * a warm-yellow upper beak, a folded pale wing and a bright charcoal eye.
 * Gradient ids are isolated per instance via useId().
 */
export function PelicanMascot({ size = 48, className }: PelicanMascotProps) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const bodyId = `pa-body-${uid}`;
  const pouchId = `pa-pouch-${uid}`;
  const glowId = `pa-glow-${uid}`;

  return (
    <svg
      className={className}
      viewBox="0 0 64 64"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        {/* Cream-white feather gradient */}
        <linearGradient id={bodyId} x1="16" y1="10" x2="46" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#FEF3C7" />
        </linearGradient>

        {/* Amber-orange pouch gradient */}
        <linearGradient id={pouchId} x1="40" y1="22" x2="57" y2="40" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FCD34D" />
          <stop offset="55%" stopColor="#FB923C" />
          <stop offset="100%" stopColor="#EA580C" />
        </linearGradient>

        {/* Soft warm ground glow */}
        <radialGradient id={glowId} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#FDE68A" stopOpacity="0.5" />
          <stop offset="100%" stopColor="#FDE68A" stopOpacity="0" />
        </radialGradient>
      </defs>

      {/* Soft amber ground glow (no square frame) */}
      <ellipse cx="32" cy="57.5" rx="19" ry="4.5" fill={`url(#${glowId})`} />

      {/* Rounded cream body */}
      <path
        d="M16 33 C9 37 8 47 12 53 C16 58 25 60 34 58 C43 56 48 50 47 43 C46 36 39 31 31 31 C25 31 20 30 16 33 Z"
        fill={`url(#${bodyId})`}
        stroke="rgba(148,163,184,0.22)"
        strokeWidth="1"
      />

      {/* Folded wing with a pale, low-saturation accent */}
      <path
        d="M17 37 C13 41 14 48 19 52 C24 56 32 55 36 50 C31 49 25 46 23 41 C22 38 20 37 17 37 Z"
        fill="#E2E8F0"
        opacity="0.9"
      />
      <path
        d="M20 41 C20 46 24 50 29 52"
        fill="none"
        stroke="#CBD5E1"
        strokeWidth="1"
        strokeLinecap="round"
        opacity="0.9"
      />

      {/* Head + neck */}
      <path
        d="M31 9 C23 9 19 15 20 22 C20 27 24 30 30 30 C36 30 40 27 40 22 C41 16 37 9 31 9 Z"
        fill={`url(#${bodyId})`}
        stroke="rgba(148,163,184,0.22)"
        strokeWidth="1"
      />

      {/* Lively little head tuft */}
      <path
        d="M27 9.5 C25.5 6 28 3.5 31 4.5 C29.5 6.2 29.6 8 30.6 9.4 Z"
        fill="#FEF3C7"
        stroke="rgba(148,163,184,0.22)"
        strokeWidth="0.75"
      />

      {/* Plump amber-orange pouch */}
      <path
        d="M39 22 L60 22 C59.4 31 52.5 39 44 39 C39.2 39 36 34.2 36 28.4 C36 25.6 37.2 23.2 39 22 Z"
        fill={`url(#${pouchId})`}
        stroke="#EA580C"
        strokeOpacity="0.22"
        strokeWidth="0.75"
      />

      {/* Long warm-yellow upper beak */}
      <path
        d="M38.5 18.4 C46 16 55 17.6 61 20.6 C61.7 21 61.4 22 60.6 22 L39 22.8 Z"
        fill="#FDE047"
        stroke="#FACC15"
        strokeWidth="0.5"
        strokeLinejoin="round"
      />

      {/* Friendly smile at the bill corner */}
      <path
        d="M40.5 23.4 C43.4 25.4 46.4 25.2 49 23.8"
        fill="none"
        stroke="#C2410C"
        strokeWidth="0.9"
        strokeLinecap="round"
        opacity="0.5"
      />

      {/* Bright charcoal eye with highlight */}
      <circle cx="34" cy="17" r="2.4" fill="#1E293B" />
      <circle cx="34.8" cy="16.2" r="0.8" fill="#FFFFFF" />

      {/* Restrained warm cheek blush */}
      <ellipse cx="30" cy="23" rx="2.2" ry="1.5" fill="#FCA5A5" opacity="0.5" />
    </svg>
  );
}
