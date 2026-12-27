import { useState, useRef, useEffect } from 'react';
import type { EventGroupId, EventGroupInfo } from '../utils/eventGroups';

interface TypeSelectProps {
  value: EventGroupId | null;
  options: readonly EventGroupInfo[];
  onChange: (value: EventGroupId | null) => void;
}

function ColorDot({ color }: { color: string }) {
  return (
    <span
      className="type-color-dot"
      style={{ backgroundColor: color }}
    />
  );
}

function TypeSelect({ value, options, onChange }: TypeSelectProps) {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // Close when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Close on escape
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  const handleSelect = (optionValue: EventGroupId | null) => {
    onChange(optionValue);
    setIsOpen(false);
  };

  const selected = options.find((opt) => opt.id === value);

  return (
    <div className="type-select" ref={containerRef}>
      <button
        type="button"
        className="type-select-trigger"
        onClick={() => setIsOpen(!isOpen)}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
      >
        <span className="type-select-value">
          {selected ? (
            <>
              {selected.label}
              <ColorDot color={selected.color} />
            </>
          ) : (
            <>
              Any
              <span className="type-color-dots">
                {options.map((opt) => (
                  <ColorDot key={opt.id} color={opt.color} />
                ))}
              </span>
            </>
          )}
        </span>
        <span className="type-select-arrow"></span>
      </button>

      {isOpen && (
        <div className="type-select-dropdown" role="listbox">
          <div
            className={`type-select-option ${value === null ? 'selected' : ''}`}
            onClick={() => handleSelect(null)}
            role="option"
            aria-selected={value === null}
          >
            <span>Any</span>
            <span className="type-color-dots">
              {options.map((opt) => (
                <ColorDot key={opt.id} color={opt.color} />
              ))}
            </span>
          </div>
          {options.map((option) => (
            <div
              key={option.id}
              className={`type-select-option ${value === option.id ? 'selected' : ''}`}
              onClick={() => handleSelect(option.id)}
              role="option"
              aria-selected={value === option.id}
            >
              <span>{option.label}</span>
              <ColorDot color={option.color} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default TypeSelect;
