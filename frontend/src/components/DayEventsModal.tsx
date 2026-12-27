import type { Event } from '../types/event';
import { eventBadges, eventColor } from '../utils/eventGroups';

interface DayEventsModalProps {
  date: Date;
  events: Event[];
  onClose: () => void;
  onEventClick: (event: Event) => void;
  isCloseDisabled?: () => boolean; // Called at click time to check if close should be prevented
  backdropDisabled?: boolean; // When true, backdrop pointer events are disabled entirely
}

function formatTime(event: Event): string {
  const date = new Date(event.startDate);
  return date.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}

function DayEventsModal({ date, events, onClose, onEventClick, isCloseDisabled, backdropDisabled }: DayEventsModalProps) {
  const dateStr = date.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });

  const handleBackdropClick = (e: React.MouseEvent) => {
    // Check at click time if close should be prevented
    if (isCloseDisabled?.()) return;
    if (e.target === e.currentTarget) {
      onClose();
    }
  };

  return (
    <div
      className="day-events-backdrop"
      onClick={handleBackdropClick}
      style={backdropDisabled ? { pointerEvents: 'none' } : undefined}
    >
      <div className="day-events-modal">
        <div className="day-events-header">{dateStr}</div>
        <div className="day-events-list">
          {events.map((event) => {
            const color = eventColor(event);
            const shop = event.organizer || event.city || 'Event';
            return (
              <button
                key={event.id}
                className="day-event-item"
                onClick={() => onEventClick(event)}
                style={{ backgroundColor: color }}
              >
                <span className="day-event-text">{formatTime(event)} | {shop}</span>
                {eventBadges(event).map((badge) => (
                  <span key={badge} className="event-badge">{badge}</span>
                ))}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export default DayEventsModal;
