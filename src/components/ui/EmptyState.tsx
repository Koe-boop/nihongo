import React from 'react';

interface EmptyStateProps {
  icon: React.ReactNode;
  title: string;
  description: string;
  action?: React.ReactNode;
}

export function EmptyState({ icon, title, description, action }: EmptyStateProps) {
  return (
    <div className="rounded-2xl bg-surface border border-line px-6 py-10 text-center flex flex-col items-center">
      <div className="w-12 h-12 rounded-2xl bg-accent/10 text-accent-strong dark:text-accent flex items-center justify-center mb-4">
        {icon}
      </div>
      <h3 className="text-base font-semibold text-text">{title}</h3>
      <p className="mt-1.5 text-sm text-text-muted max-w-md leading-relaxed">
        {description}
      </p>
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}
