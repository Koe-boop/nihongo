interface ProgressRingProps {
  value: number;
  max: number;
  size?: number;
  strokeWidth?: number;
  colorClass?: string;
  trackClassName?: string;
  labelClassName?: string;
  label?: string;
}

export function ProgressRing({
  value,
  max,
  size = 52,
  strokeWidth = 5,
  colorClass = 'stroke-[#2563EB] dark:stroke-[#38BDF8]',
  trackClassName = 'stroke-slate-200/80 dark:stroke-slate-800',
  labelClassName = 'text-[#172033] dark:text-slate-100',
  label,
}: ProgressRingProps) {
  const safeMax = Math.max(1, max);
  const pct = Math.min(100, Math.max(0, Math.round((value / safeMax) * 100)));
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (pct / 100) * circumference;

  return (
    <div className="relative inline-flex items-center justify-center shrink-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={strokeWidth}
          className={trackClassName}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          className={`${colorClass} transition-all duration-300`}
        />
      </svg>
      <span className={`absolute text-[11px] font-semibold tabular-nums ${labelClassName}`}>
        {label ?? `${pct}%`}
      </span>
    </div>
  );
}
