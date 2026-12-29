import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import FullCalendar from '@fullcalendar/react';
import dayGridPlugin from '@fullcalendar/daygrid';
import interactionPlugin from '@fullcalendar/interaction';
import type {
  DayCellMountArg,
  EventClickArg,
  EventContentArg,
  EventHoveringArg,
  DatesSetArg,
  MoreLinkArg,
} from '@fullcalendar/core';
import type { DateClickArg } from '@fullcalendar/interaction';
import { MAX_AVAILABILITY_IDS, getEvents, getTournamentAvailability } from '../services/api';
import type { Event } from '../types/event';
import { dateMarkerToLocalDate, dayStringToLocalDate, localDateKey } from '../lib/calendarDates';
import { clampCardX, dayEventCounts, dayListLabel } from '../lib/calendarGrid';
import { EVENT_GROUPS, eventColor, parseGroupFilter } from '../lib/eventGroups';
import EventFilters, { type EventFilters as Filters } from '../components/EventFilters';
import EventTooltip from '../components/EventTooltip';
import { isRankingsPreview } from '../lib/preview';
import { locationControl, sameSpot, shouldAutoLocate } from '../lib/geolocation';
import { useCurrentLocation } from '../hooks/useCurrentLocation';
import DayEventsModal from '../components/DayEventsModal';

// Miles to km conversion
const MILES_TO_KM = 1.60934;

// The fallback, not the default: current location is tried first and this is
// where a reader lands when it cannot be had. See the init effect below.
const DEFAULT_LOCATION = {
  lat: 37.7749,
  lng: -122.4194,
  displayName: 'San Francisco, CA',
};

const DEFAULT_DISTANCE_MILES = 25;

/**
 * How long the hover card outlives the pointer leaving a chip.
 *
 * The card has links in it and the pointer has to get there, which means
 * crossing ten pixels of nothing - and on the way the chip's `mouseleave`
 * fires. Closing on that event, which is what this page used to do, is what
 * made the card's contents unreachable by mouse on any day without a
 * "+N more" link to escape through.
 *
 * 220ms is long enough for a deliberate move onto the card's footer and short
 * enough that a card left behind by a pointer heading somewhere else is gone
 * before anyone reads it as stuck. Any chip entered inside the window cancels
 * the close and swaps the content, so sweeping along a row of chips still
 * shows one card, not a trail of them.
 */
const HOVER_CARD_CLOSE_DELAY_MS = 220;

/** `.event-tooltip`'s own `max-width` in index.css, which `clampCardX` needs. */
const HOVER_CARD_MAX_WIDTH = 300;

/** The gap the clamp keeps between a clamped card and the viewport edge. */
const HOVER_CARD_VIEWPORT_MARGIN = 8;

/**
 * Marks a day cell that has events, so CSS can say the cell is clickable.
 *
 * Applied to the `<td>` rather than read off a `:has()` selector because the
 * cell has to answer for the day *the counts* know about, which is the same
 * set `getEventsForDate` will open - and because a day whose chips are all
 * hidden behind "+N more" still has events.
 */
const DAY_HAS_EVENTS_CLASS = 'day-has-events';

// Filter out full events if the setting is off.
const isEventFull = (event: Event): boolean =>
  event.capacity != null && event.capacity > 0 &&
  event.playerCount != null && event.playerCount >= event.capacity;

interface CalendarEvent {
  id: string;
  title: string;
  start: string;
  backgroundColor: string;
  borderColor: string;
  extendedProps: {
    event: Event;
  };
}

// Calculate the valid date range (3 months from today)
function getValidDateRange() {
  const now = new Date();
  const minDate = new Date(now);
  minDate.setMonth(minDate.getMonth() - 1);
  minDate.setDate(1);

  const maxDate = new Date(now);
  maxDate.setMonth(maxDate.getMonth() + 3);
  maxDate.setDate(0);

  return { minDate, maxDate };
}

// Convert UTC startDate to local time string (e.g., "7:00 PM")
function formatEventTime(event: Event): string {
  const date = new Date(event.startDate);
  return date.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}

// Create display title: "Time | Shop Name" (desktop) or just "Time" (mobile)
function formatEventTitle(event: Event, isMobile: boolean): string {
  const time = formatEventTime(event);
  if (isMobile) {
    return time;
  }
  const shop = event.organizer || event.city || 'Event';
  return `${time} | ${shop}`;
}

// Mobile/tablet detection via user agent
// Source: https://stackoverflow.com/a/11381730
// Posted by Michael Zaporozhets, modified by community. License: CC BY-SA 4.0
function isMobileOrTablet(): boolean {
  const a = navigator.userAgent || navigator.vendor || (window as unknown as { opera?: string }).opera || '';
  return /(android|bb\d+|meego).+mobile|avantgo|bada\/|blackberry|blazer|compal|elaine|fennec|hiptop|iemobile|ip(hone|od)|iris|kindle|lge |maemo|midp|mmp|mobile.+firefox|netfront|opera m(ob|in)i|palm( os)?|phone|p(ixi|re)\/|plucker|pocket|psp|series(4|6)0|symbian|treo|up\.(browser|link)|vodafone|wap|windows ce|xda|xiino|android|ipad|playbook|silk/i.test(a) ||
    /1207|6310|6590|3gso|4thp|50[1-6]i|770s|802s|a wa|abac|ac(er|oo|s\-)|ai(ko|rn)|al(av|ca|co)|amoi|an(ex|ny|yw)|aptu|ar(ch|go)|as(te|us)|attw|au(di|\-m|r |s )|avan|be(ck|ll|nq)|bi(lb|rd)|bl(ac|az)|br(e|v)w|bumb|bw\-(n|u)|c55\/|capi|ccwa|cdm\-|cell|chtm|cldc|cmd\-|co(mp|nd)|craw|da(it|ll|ng)|dbte|dc\-s|devi|dica|dmob|do(c|p)o|ds(12|\-d)|el(49|ai)|em(l2|ul)|er(ic|k0)|esl8|ez([4-7]0|os|wa|ze)|fetc|fly(\-|_)|g1 u|g560|gene|gf\-5|g\-mo|go(\.w|od)|gr(ad|un)|haie|hcit|hd\-(m|p|t)|hei\-|hi(pt|ta)|hp( i|ip)|hs\-c|ht(c(\-| |_|a|g|p|s|t)|tp)|hu(aw|tc)|i\-(20|go|ma)|i230|iac( |\-|\/)|ibro|idea|ig01|ikom|im1k|inno|ipaq|iris|ja(t|v)a|jbro|jemu|jigs|kddi|keji|kgt( |\/)|klon|kpt |kwc\-|kyo(c|k)|le(no|xi)|lg( g|\/(k|l|u)|50|54|\-[a-w])|libw|lynx|m1\-w|m3ga|m50\/|ma(te|ui|xo)|mc(01|21|ca)|m\-cr|me(rc|ri)|mi(o8|oa|ts)|mmef|mo(01|02|bi|de|do|t(\-| |o|v)|zz)|mt(50|p1|v )|mwbp|mywa|n10[0-2]|n20[2-3]|n30(0|2)|n50(0|2|5)|n7(0(0|1)|10)|ne((c|m)\-|on|tf|wf|wg|wt)|nok(6|i)|nzph|o2im|op(ti|wv)|oran|owg1|p800|pan(a|d|t)|pdxg|pg(13|\-([1-8]|c))|phil|pire|pl(ay|uc)|pn\-2|po(ck|rt|se)|prox|psio|pt\-g|qa\-a|qc(07|12|21|32|60|\-[2-7]|i\-)|qtek|r380|r600|raks|rim9|ro(ve|zo)|s55\/|sa(ge|ma|mm|ms|ny|va)|sc(01|h\-|oo|p\-)|sdk\/|se(c(\-|0|1)|47|mc|nd|ri)|sgh\-|shar|sie(\-|m)|sk\-0|sl(45|id)|sm(al|ar|b3|it|t5)|so(ft|ny)|sp(01|h\-|v\-|v )|sy(01|mb)|t2(18|50)|t6(00|10|18)|ta(gt|lk)|tcl\-|tdg\-|tel(i|m)|tim\-|t\-mo|to(pl|sh)|ts(70|m\-|m3|m5)|tx\-9|up(\.b|g1|si)|utst|v400|v750|veri|vi(rg|te)|vk(40|5[0-3]|\-v)|vm40|voda|vulc|vx(52|53|60|61|70|80|81|83|85|98)|w3c(\-| )|webc|whit|wi(g |nc|nw)|wmlb|wonu|x700|yas\-|your|zeto|zte\-/i.test(a.substr(0, 4));
}

// Hook version - value is constant since user agent doesn't change
function useIsMobile() {
  return useState(() => isMobileOrTablet())[0];
}

// localStorage keys
const SETTINGS_KEY = 'riftfound_settings';
const EVENTS_CACHE_KEY = 'riftfound_events_cache';

interface EventsCache {
  events: Event[];
  tooMany: boolean;
  timestamp: number;
  month: string; // YYYY-MM format for the cached month
}

// Get current month in YYYY-MM format
function getCurrentMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function loadCachedEvents(): EventsCache | null {
  try {
    const stored = localStorage.getItem(EVENTS_CACHE_KEY);
    if (stored) {
      const cache = JSON.parse(stored) as EventsCache;
      // Only use cache if it's for the current month
      if (cache.month === getCurrentMonth()) {
        return cache;
      }
    }
  } catch {
    // Ignore parse errors
  }
  return null;
}

function saveCachedEvents(events: Event[], tooMany: boolean): void {
  try {
    const cache: EventsCache = {
      events,
      tooMany,
      timestamp: Date.now(),
      month: getCurrentMonth(),
    };
    localStorage.setItem(EVENTS_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Ignore storage errors (quota exceeded, etc.)
  }
}

interface Settings {
  weekStartsOnMonday: boolean;
  useKilometers: boolean;
  showFullEvents: boolean;
  location?: {
    lat: number;
    lng: number;
    displayName: string;
  };
  distanceMiles?: number;
  metricId?: string;
  /**
   * This browser has been asked for its location automatically, once, whatever
   * it answered. A dismissed prompt is indistinguishable from one that was
   * never shown - both leave the permission in `prompt` - so without this flag
   * "try current location first" becomes "prompt on every single load". See
   * `shouldAutoLocate`.
   */
  geoAutoAsked?: boolean;
}

const DEFAULT_SETTINGS: Settings = {
  weekStartsOnMonday: false,
  useKilometers: false,
  showFullEvents: true,
};

function loadSettings(): Settings {
  let settings = DEFAULT_SETTINGS;
  try {
    const stored = localStorage.getItem(SETTINGS_KEY);
    if (stored) {
      settings = { ...DEFAULT_SETTINGS, ...JSON.parse(stored) };
    }
  } catch {
    // Ignore parse errors
  }

  // Generate metricId if missing (for analytics deduplication across IP changes)
  if (!settings.metricId) {
    settings = { ...settings, metricId: crypto.randomUUID() };
    saveSettings(settings);
  }

  // Set as cookie so CloudFront logs capture it
  document.cookie = `mid=${settings.metricId}; path=/; max-age=31536000; SameSite=Lax`;

  return settings;
}

function saveSettings(settings: Settings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage errors
  }
}

// URL param names
const URL_PARAMS = {
  LAT: 'lat',
  LNG: 'lng',
  DISTANCE: 'distance',
  LOCATION: 'location',
  FORMAT: 'format',
} as const;

// Parse filters from URL search params
function parseFiltersFromURL(searchParams: URLSearchParams): Partial<Filters> | null {
  const lat = searchParams.get(URL_PARAMS.LAT);
  const lng = searchParams.get(URL_PARAMS.LNG);
  const distance = searchParams.get(URL_PARAMS.DISTANCE);
  const locationName = searchParams.get(URL_PARAMS.LOCATION);
  const format = searchParams.get(URL_PARAMS.FORMAT);

  // Need at least lat/lng to have a valid location from URL
  if (!lat || !lng) {
    return null;
  }

  const parsedLat = parseFloat(lat);
  const parsedLng = parseFloat(lng);

  if (isNaN(parsedLat) || isNaN(parsedLng)) {
    return null;
  }

  const filters: Partial<Filters> = {
    location: {
      lat: parsedLat,
      lng: parsedLng,
      displayName: locationName || 'Shared Location',
    },
  };

  if (distance) {
    const parsedDistance = parseInt(distance, 10);
    if (!isNaN(parsedDistance) && parsedDistance > 0) {
      filters.distanceMiles = parsedDistance;
    }
  }

  // `format` holds an event group. Links shared before the groups existed hold an
  // event type name instead ('Nexus Night', ...), which maps to its group.
  const group = parseGroupFilter(format);
  if (group) {
    filters.format = group;
  }

  return filters;
}

// Build a shareable URL from filters
function buildShareableURL(filters: Filters): string {
  const params = new URLSearchParams();

  if (filters.location) {
    params.set(URL_PARAMS.LAT, filters.location.lat.toFixed(4));
    params.set(URL_PARAMS.LNG, filters.location.lng.toFixed(4));
    if (filters.location.displayName && filters.location.displayName !== 'Shared Location') {
      params.set(URL_PARAMS.LOCATION, filters.location.displayName);
    }
  }

  if (filters.distanceMiles !== DEFAULT_DISTANCE_MILES) {
    params.set(URL_PARAMS.DISTANCE, filters.distanceMiles.toString());
  }

  if (filters.format) {
    params.set(URL_PARAMS.FORMAT, filters.format);
  }

  const queryString = params.toString();
  return `${window.location.origin}${window.location.pathname}${queryString ? `?${queryString}` : ''}`;
}

interface CalendarPageProps {
  /**
   * False while the Ranking tab is showing. The calendar stays mounted so its
   * state and caches survive the tab switch; FullCalendar just has to
   * re-measure when it becomes visible again.
   */
  active?: boolean;
}

function CalendarPage({ active = true }: CalendarPageProps) {
  const [searchParams] = useSearchParams();
  // Load cached events on initial render for instant display
  const [initialCache] = useState(() => loadCachedEvents());
  const hasCachedEvents = initialCache !== null && initialCache.events.length > 0;
  const [events, setEvents] = useState<Event[]>(() => initialCache?.events ?? []);
  // If we have cached events, don't show loading overlay - show cached data immediately
  const [loading, setLoading] = useState(!hasCachedEvents);
  const [isRefreshing, setIsRefreshing] = useState(hasCachedEvents); // Start refreshing if we have cached data
  const [error, setError] = useState<string | null>(null);
  const [tooManyEvents, setTooManyEvents] = useState(() => initialCache?.tooMany ?? false);
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const settingsRef = useRef<HTMLDivElement>(null);

  // Check URL params first, then fall back to saved settings, then default
  const urlFilters = useMemo(() => parseFiltersFromURL(searchParams), [searchParams]);
  const initialLocation = urlFilters?.location ?? settings.location ?? DEFAULT_LOCATION;
  const initialDistance = urlFilters?.distanceMiles ?? settings.distanceMiles ?? DEFAULT_DISTANCE_MILES;
  const initialFormat = urlFilters?.format ?? null;

  // Staged filters (what user is editing)
  const [stagedFilters, setStagedFilters] = useState<Filters>(() => ({
    location: initialLocation,
    distanceMiles: initialDistance,
    format: initialFormat,
  }));

  // Applied filters (what's actually being used for the query)
  const [appliedFilters, setAppliedFilters] = useState<Filters>(() => ({
    location: initialLocation,
    distanceMiles: initialDistance,
    format: initialFormat,
  }));

  const [tooltipEvent, setTooltipEvent] = useState<Event | null>(null);
  const [tooltipPosition, setTooltipPosition] = useState({ x: 0, y: 0 });
  const [dayEventsModal, setDayEventsModal] = useState<{ date: Date; events: Event[] } | null>(null);
  // Events known to have standings or a roster, so a trophy on their chip
  // leads somewhere. Swept over the whole visible range - see loadAvailability.
  const [tournamentIds, setTournamentIds] = useState<ReadonlySet<string>>(() => new Set<string>());
  const askedForAvailabilityRef = useRef<Set<string>>(new Set());
  // Track when tooltip just closed to prevent touch event from also closing the modal
  // Use ref so we can check it at click time, not render time
  const modalDisabledUntilRef = useRef(0);
  // The pending hover-card close. See HOVER_CARD_CLOSE_DELAY_MS.
  const tooltipCloseTimerRef = useRef<number | null>(null);
  // Whether the pointer is on the hover card's footer. See below.
  const pointerOnCardRef = useRef(false);

  const calendarRef = useRef<FullCalendar>(null);
  // The rendered grid, for the one job that needs the real DOM: keeping each
  // day cell's own affordance - its class and its date number's name - in step
  // with the events. `getApi()` returns a `CalendarApi`, which does not publish
  // its root element.
  const calendarWrapperRef = useRef<HTMLDivElement>(null);
  const [searchTrigger, setSearchTrigger] = useState(0);
  const isUserSearchRef = useRef(false); // Track if search was user-initiated
  const isMobile = useIsMobile();

  /*
   * The hover card's lifetime.
   *
   * It used to be exactly the pointer's time on the chip, which made the links
   * inside it unreachable: moving towards the card is moving off the chip. So
   * leaving a chip only *schedules* the close, and two things stop it -
   * entering another chip, which replaces the card, and the pointer being on
   * the card's footer, the one part of it that takes pointer events at all.
   *
   * **The footer is a flag, not a cancel, and that is not an accident.** The
   * obvious shape - cancel the pending close on the footer's `mouseenter` -
   * does not work, because the two events arrive in the wrong order. React
   * synthesises `onMouseEnter` from the *`mouseout` of the element being
   * left*, when the thing being entered is also React-managed; FullCalendar's
   * `eventMouseLeave` rides a real `mouseleave` on the chip, which the spec
   * fires after that `mouseout`. So the cancel lands first, on a timer that
   * does not exist yet, and the schedule that follows it wins. This was
   * watched happening in a browser, not guessed at afterwards: the first
   * version closed the card under a stationary pointer. Asking "is the pointer
   * on the footer" at schedule time is immune to the ordering entirely.
   *
   * Nothing here makes the card sticky. There is no path that holds it open
   * without the pointer being on a chip or on that footer, the flag is cleared
   * on every route that puts a card up or takes one down, and the body of the
   * card stays transparent to the mouse, so a pointer crossing it is hovering
   * the grid underneath exactly as before.
   */
  const cancelTooltipClose = useCallback(() => {
    if (tooltipCloseTimerRef.current !== null) {
      window.clearTimeout(tooltipCloseTimerRef.current);
      tooltipCloseTimerRef.current = null;
    }
  }, []);

  const scheduleTooltipClose = useCallback(() => {
    cancelTooltipClose();
    if (pointerOnCardRef.current) return;
    tooltipCloseTimerRef.current = window.setTimeout(() => {
      tooltipCloseTimerRef.current = null;
      setTooltipEvent(null);
    }, HOVER_CARD_CLOSE_DELAY_MS);
  }, [cancelTooltipClose]);

  const handleFooterEnter = useCallback(() => {
    pointerOnCardRef.current = true;
    cancelTooltipClose();
  }, [cancelTooltipClose]);

  const handleFooterLeave = useCallback(() => {
    pointerOnCardRef.current = false;
    scheduleTooltipClose();
  }, [scheduleTooltipClose]);

  // A timer that fires into an unmounted page is a React warning and a leak.
  useEffect(() => cancelTooltipClose, [cancelTooltipClose]);

  // "Use my current location" - one owner for the page-load default and the
  // button in the filters, which used to be two separate implementations.
  const geo = useCurrentLocation();
  // Mount effects run twice under StrictMode in development, and this one
  // prompts for a permission, so it is guarded by a ref rather than by state.
  const locationInitializedRef = useRef(false);
  // The reader has picked a place by hand. A fix that arrives afterwards - the
  // prompt can sit open for as long as they like - must not land on top of it.
  const readerPickedLocationRef = useRef(false);

  // Track current visible date range for incremental fetching
  const [visibleDateRange, setVisibleDateRange] = useState<{ start: Date; end: Date } | null>(null);

  // Cache for fetched events by date range + filters
  const eventsCacheRef = useRef<Map<string, { events: Event[]; tooMany: boolean }>>(new Map());

  const { minDate, maxDate } = useMemo(() => getValidDateRange(), []);

  // Fetch events when search is triggered or visible date range changes
  useEffect(() => {
    if (searchTrigger === 0) return; // Don't fetch on initial render
    if (!visibleDateRange) return; // Wait for calendar to initialize

    // Capture for use in async function
    const dateRange = visibleDateRange;

    // Build cache key from date range + filters
    const radiusKm = settings.useKilometers
      ? appliedFilters.distanceMiles
      : appliedFilters.distanceMiles * MILES_TO_KM;
    const cacheKey = JSON.stringify({
      start: dateRange.start.toISOString(),
      end: dateRange.end.toISOString(),
      lat: appliedFilters.location?.lat,
      lng: appliedFilters.location?.lng,
      radiusKm,
      format: appliedFilters.format,
    });

    // Check in-memory cache - show cached data immediately, then refresh in background
    const cached = eventsCacheRef.current.get(cacheKey);
    if (cached) {
      console.log('Cache hit for:', cacheKey);
      setEvents(cached.events);
      setTooManyEvents(cached.tooMany);
      setLoading(false);
    } else {
      console.log('Cache miss, fetching:', cacheKey);
    }

    async function fetchEvents() {
      const isUserSearch = isUserSearchRef.current;
      isUserSearchRef.current = false; // Reset for next search

      // User-initiated search: clear events and show loading
      // Initial load: keep stale data visible and show "Updating..." if we have data
      const hasStaleData = events.length > 0;
      if (isUserSearch) {
        setEvents([]);
        setLoading(true);
        setIsRefreshing(false);
      } else if (hasStaleData) {
        setIsRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        const response = await getEvents({
          calendarMode: true,
          startDateFrom: dateRange.start.toISOString(),
          startDateTo: dateRange.end.toISOString(),
          ...(appliedFilters.location && {
            lat: appliedFilters.location.lat,
            lng: appliedFilters.location.lng,
            radiusKm,
          }),
          ...(appliedFilters.format && {
            eventGroup: appliedFilters.format,
          }),
        });
        setEvents(response.data);
        // Show warning if we hit the 1000 event limit
        const tooMany = response.pagination.total >= 1000;
        setTooManyEvents(tooMany);

        // Cache the result in memory
        eventsCacheRef.current.set(cacheKey, { events: response.data, tooMany });

        // Persist to localStorage only if viewing today's month
        const now = new Date();
        const viewingCurrentMonth = dateRange.start <= now && now <= dateRange.end;
        if (viewingCurrentMonth) {
          saveCachedEvents(response.data, tooMany);
        }
      } catch {
        // Show error for user searches or when we have no data to fall back on
        if (isUserSearch || !hasStaleData) {
          setError('Failed to load events. Please try again.');
        }
      } finally {
        setLoading(false);
        setIsRefreshing(false);
      }
    }

    fetchEvents();
  }, [searchTrigger, appliedFilters, settings.useKilometers, visibleDateRange]);

  // Close settings popover when clicking outside
  useEffect(() => {
    if (!settingsOpen) return;

    const handleClickOutside = (e: MouseEvent) => {
      if (settingsRef.current && !settingsRef.current.contains(e.target as Node)) {
        setSettingsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [settingsOpen]);

  // Toggle week start setting
  const handleToggleWeekStart = useCallback(() => {
    setSettings(prev => {
      const updated = { ...prev, weekStartsOnMonday: !prev.weekStartsOnMonday };
      saveSettings(updated);
      return updated;
    });
  }, []);

  // Toggle distance units setting
  const handleToggleUnits = useCallback(() => {
    setSettings(prev => {
      const updated = { ...prev, useKilometers: !prev.useKilometers };
      saveSettings(updated);
      return updated;
    });
  }, []);

  // Toggle show full events setting
  const handleToggleShowFullEvents = useCallback(() => {
    setSettings(prev => {
      const updated = { ...prev, showFullEvents: !prev.showFullEvents };
      saveSettings(updated);
      return updated;
    });
  }, []);

  // Handle share button click - copy shareable URL to clipboard
  const handleShare = useCallback(async () => {
    const url = buildShareableURL(appliedFilters);
    try {
      await navigator.clipboard.writeText(url);
      setToastMessage('Copied shareable link to clipboard!');
      // Auto-hide toast after 3 seconds
      setTimeout(() => setToastMessage(null), 3000);
    } catch {
      // Fallback for browsers that don't support clipboard API
      setToastMessage('Could not copy link. URL: ' + url);
      setTimeout(() => setToastMessage(null), 5000);
    }
  }, [appliedFilters]);

  // Handle search button click
  // Accepts optional filters to apply directly (avoids race condition when geocoding)
  //
  // `userInitiated` is false for the one search nobody asked for: the automatic
  // current-location fix on load. A user search blanks the grid and raises the
  // loading overlay, which is right when someone pressed Search and wrong when
  // a fix quietly arrives behind events that are already drawn.
  const handleSearch = useCallback((filtersOverride?: Filters, userInitiated = true) => {
    const filtersToApply = filtersOverride ?? stagedFilters;
    setAppliedFilters(filtersToApply);
    if (filtersOverride) {
      setStagedFilters(filtersOverride);
    }
    // Save location and distance to settings
    if (filtersToApply.location) {
      const locationToSave = filtersToApply.location;
      setSettings(prev => {
        const updated = {
          ...prev,
          location: locationToSave,
          distanceMiles: filtersToApply.distanceMiles,
        };
        saveSettings(updated);
        return updated;
      });
    }
    if (userInitiated) {
      isUserSearchRef.current = true;
      readerPickedLocationRef.current = true;
    }
    setSearchTrigger(t => t + 1);
  }, [stagedFilters]);

  // Read at press time rather than closed over, because a press is async: the
  // reader can change the distance or the type while the fix is in flight.
  const stagedFiltersRef = useRef(stagedFilters);
  stagedFiltersRef.current = stagedFilters;

  // Search near a fix, keeping every other staged filter as it stands.
  const applyPlace = useCallback((place: Filters['location'], userInitiated: boolean) => {
    handleSearch({ ...stagedFiltersRef.current, location: place }, userInitiated);
  }, [handleSearch]);

  /**
   * Where to look, on load.
   *
   * **Current location is the default.** The order is: a shared URL, then the
   * reader's own position, then the last place they looked, then San Francisco.
   * Only the first of those outranks the position - the calendar's filters are
   * shareable, and a `?lat=&lng=` link is a deliberate statement about where to
   * look that a permission prompt has no business interrupting.
   *
   * `shouldAutoLocate` decides whether asking is allowed at all; it is pure and
   * tested, and the reasons are written down there - chiefly that the automatic
   * prompt fires once per browser and never again, so a reader who said no is
   * not asked on every visit.
   *
   * The fetch is **not** held behind the fix when there is already a place to
   * draw. A returning reader would otherwise sit in front of a blank calendar
   * for as long as the permission prompt stayed open, which is a worse first
   * paint than the city they were looking at yesterday; the fix re-searches
   * when it lands, and `sameSpot` drops that second request when they have not
   * actually moved.
   */
  useEffect(() => {
    if (locationInitializedRef.current) return;
    locationInitializedRef.current = true;

    const sharedLocation = Boolean(urlFilters?.location);
    const savedLocation = settings.location ?? null;

    const run = async () => {
      const permission = await geo.probe();
      const auto = shouldAutoLocate({
        support: geo.support,
        sharedLocation,
        permission,
        autoAsked: Boolean(settings.geoAutoAsked),
      });

      // Draw something straight away unless the fix is the only place we have.
      if (!auto || sharedLocation || savedLocation) {
        setSearchTrigger(t => t + 1);
      }

      if (!auto) return;

      // Remember that we asked, before the prompt rather than after it: a
      // reader who closes the tab on the open prompt has still been asked.
      // `granted` needs no prompt to read, so it is not spent on this.
      if (permission !== 'granted') {
        setSettings(prev => {
          if (prev.geoAutoAsked) return prev;
          const updated = { ...prev, geoAutoAsked: true };
          saveSettings(updated);
          return updated;
        });
      }

      const place = await geo.locate('auto');

      if (!place) {
        // Denied, timed out, or the device could not say. The filters already
        // hold the saved location or San Francisco, so there is nothing to
        // correct - only a first search to start if we were waiting on this.
        if (!sharedLocation && !savedLocation) setSearchTrigger(t => t + 1);
        return;
      }

      // The reader searched for somewhere while the prompt was open: that is a
      // choice, and it outranks a fix they never asked for.
      if (readerPickedLocationRef.current) return;
      if (sameSpot(place, appliedFilters.location)) return;

      applyPlace(place, false);
    };

    run();
    // Deliberately one-shot: this is the load-time decision, and every input it
    // reads is settled by first render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * The button in the filters.
   *
   * `locate` is called **even when the permission is known to be denied**, and
   * that is the point rather than an oversight: a denied permission makes
   * `getCurrentPosition` fail immediately with `PERMISSION_DENIED` without
   * showing anybody a prompt, so the call is free - and a reader who has just
   * allowed us in their browser's site settings gets located instead of
   * lectured. When it does fail, the failure is what puts the "here is how to
   * allow it" line in the live region. See `lib/geolocation.ts`, which holds
   * the reasoning for the whole denied state.
   */
  const handleUseCurrentLocation = useCallback(async () => {
    const place = await geo.locate('user');
    if (place) applyPlace(place, true);
  }, [geo, applyPlace]);

  // What the control says, in every state. Pure, and tested.
  const currentLocationControl = useMemo(
    () =>
      locationControl({
        support: geo.support,
        permission: geo.permission,
        outcome: geo.outcome,
        attempt: geo.attempt,
        atCurrentLocation: sameSpot(geo.fix, appliedFilters.location),
        locationName: geo.fix?.displayName ?? null,
      }),
    [geo.support, geo.permission, geo.outcome, geo.attempt, geo.fix, appliedFilters.location],
  );

  // Upstream sometimes has duplicate events (same store+name+time, different IDs).
  // Collapse them, keeping the most recently created.
  //
  // Memoised, not recomputed per render: the availability sweep below keys off
  // this list's identity, and a fresh array every render would re-enter it on
  // every keystroke in the filters.
  const dedupedEvents = useMemo(() => {
    const groups = new Map<string, Event>();
    for (const e of events) {
      const shop = e.location || e.organizer || '';
      const key = `${shop}|${e.name}|${e.startDate}`;
      const existing = groups.get(key);
      if (!existing || new Date(e.createdAt) > new Date(existing.createdAt)) {
        groups.set(key, e);
      }
    }
    return Array.from(groups.values());
  }, [events]);

  const displayEvents = useMemo(
    () => (settings.showFullEvents ? dedupedEvents : dedupedEvents.filter(event => !isEventFull(event))),
    [dedupedEvents, settings.showFullEvents]
  );

  // Convert events to FullCalendar format
  const calendarEvents: CalendarEvent[] = displayEvents.map((event) => {
    const color = eventColor(event);
    return {
      id: event.id,
      title: formatEventTitle(event, isMobile),
      start: event.startDate,
      backgroundColor: color,
      borderColor: color,
      extendedProps: {
        event,
      },
    };
  });

  const handleEventClick = (info: EventClickArg) => {
    const eventData = info.event.extendedProps.event as Event;

    if (isMobile) {
      // On mobile, show the tooltip card instead of opening link
      setTooltipEvent(eventData);
      setTooltipPosition({ x: 0, y: 0 }); // Position not used in mobile mode
    } else {
      // On desktop, open via visit tracking endpoint
      const visitUrl = `/api/events/${eventData.id}/visit`;
      window.open(visitUrl, '_blank');
    }
  };

  const handleTooltipClose = useCallback(() => {
    cancelTooltipClose();
    pointerOnCardRef.current = false;
    setTooltipEvent(null);
  }, [cancelTooltipClose]);

  // Get events for a specific date, sorted by start time then ID.
  // Compare on local date components — FullCalendar buckets events by local
  // day, so a UTC-date filter would mix in events from the wrong local day.
  // `localDateKey` lives in lib/calendarDates.ts beside the marker conversion
  // the "+N more" path needs, because they are the same bug twice.
  const getEventsForDate = useCallback((date: Date): Event[] => {
    const dateStr = localDateKey(date);
    return displayEvents
      .filter((event) => localDateKey(new Date(event.startDate)) === dateStr)
      .sort((a, b) => {
        const aTime = new Date(a.startDate).getTime();
        const bTime = new Date(b.startDate).getTime();
        if (aTime !== bTime) return aTime - bTime;
        return a.id.localeCompare(b.id);
      });
  }, [displayEvents]);

  /**
   * Ask which events have standings or a roster.
   *
   * Swept over the **whole visible range** rather than one day list at a time.
   * The old per-list fetch was why the trophy had to be hidden in the grid: a
   * trophy that lights only on days whose list someone had already opened is
   * an affordance arriving after the fact. But `CalendarPage` already loads
   * every event for the range in one `calendarMode` request, so there is
   * nothing to be gained by asking late - and most days never produce a
   * "+N more" link at all, which was the only day list desktop had, so the
   * affordance was effectively unreachable there. The `+` on every day with
   * events has since removed that second problem; this sweep is what lets the
   * trophies be in place before anybody opens anything.
   *
   * Both callers - the range sweep and the day-list retry - are behind the
   * Rankings preview flag. The retry was not, and that was a leak: Rankings is
   * unlisted, and an unflagged reader opening a day list was sending requests
   * about trophies they could never be shown.
   *
   * Still batched at the endpoint's documented 50 ids a call, so a 25-mile
   * month (~50 events) is one request and a 200km one (~200) is four, once per
   * range change. Never one request per event. Ids already asked about are not
   * asked again - the answer is a fact about a past event, so it does not go
   * stale within a session, and `CalendarPage` stays mounted across a section
   * switch - and a failure quietly leaves its ids askable again, because
   * nothing else on the calendar depends on the answer.
   */
  const loadAvailability = useCallback((events: Event[]) => {
    const wanted = Array.from(
      new Set(events.map((event) => event.externalId).filter(Boolean))
    ).filter((id) => !askedForAvailabilityRef.current.has(id));
    if (wanted.length === 0) return;

    for (let offset = 0; offset < wanted.length; offset += MAX_AVAILABILITY_IDS) {
      const batch = wanted.slice(offset, offset + MAX_AVAILABILITY_IDS);
      batch.forEach((id) => askedForAvailabilityRef.current.add(id));

      getTournamentAvailability(batch)
        .then((response) => {
          // hasTournament, never hasResults: a results capture can exist with
          // status 'none' - a finished event whose organiser never ran pairings
          // through Riot's software - and that page has nothing on it.
          const found = Object.entries(response.data)
            .filter(([, availability]) => availability.hasTournament)
            .map(([externalId]) => externalId);
          if (found.length === 0) return;
          setTournamentIds((previous) => {
            const next = new Set(previous);
            found.forEach((id) => next.add(id));
            return next;
          });
        })
        .catch(() => {
          batch.forEach((id) => askedForAvailabilityRef.current.delete(id));
        });
    }
  }, []);

  // One sweep per set of loaded events, so the trophies are already in place
  // when the grid is drawn. `displayEvents` is memoised, and loadAvailability
  // drops ids it has already asked about, so a re-render costs nothing.
  // Gated on the same flag as the mode switch. Rankings is unlisted, so a
  // reader without the parameter sees no trace of it - which also means we do
  // not spend the requests asking which events have standings they cannot
  // reach.
  const rankingsPreview = isRankingsPreview(searchParams.toString());

  useEffect(() => {
    if (!rankingsPreview || displayEvents.length === 0) return;
    loadAvailability(displayEvents);
  }, [rankingsPreview, displayEvents, loadAvailability]);

  /**
   * Open a day's list. The one way in, whichever affordance was used.
   *
   * There are three: a click anywhere in a day cell, a click on its date
   * number, and the "+N more" link. They all used to build the list
   * themselves - two from `getEventsForDate`, "+N more" from FullCalendar's
   * own `allSegs` - and the first two were gated on `isMobile`, so desktop had
   * no whole-cell route at all. One opener means one source of truth for what a
   * day contains and one place the availability retry lives.
   *
   * **A day with no events opens nothing**, here rather than at each caller.
   * The cell is clickable for the mouse at all times - a `dateClick` cannot be
   * declined per cell - so this is where "nothing to show" becomes "nothing
   * happens". A dialog listing no events would be worse than the silence: it
   * answers a question the reader did not ask and then has to be dismissed.
   *
   * **Any open hover card goes with it.** The card is drawn at the pointer and
   * takes no pointer events, so a click that lands while one is up - entirely
   * possible, since leaving a chip only *schedules* the close - would otherwise
   * leave it floating over the dialog for the rest of the delay, on top of the
   * thing the reader just asked for. On a phone this cannot arise (the card is
   * withheld there, and the one a tap raises has its own backdrop), so it needs
   * no `isMobile` branch.
   *
   * `date` must already be a real local `Date`: see lib/calendarDates.ts for
   * which of FullCalendar's callbacks hand over a marker instead.
   */
  const openDayList = useCallback((date: Date) => {
    const dayEvents = getEventsForDate(date);
    if (dayEvents.length === 0) return;
    handleTooltipClose();
    setDayEventsModal({ date, events: dayEvents });
    // The range sweep has normally answered for these already; this is the
    // retry path for a batch whose request failed. Gated on the flag, like the
    // sweep itself: without it there is no trophy to light, so an unflagged
    // reader should not be sending Rankings requests either.
    if (rankingsPreview) loadAvailability(dayEvents);
  }, [getEventsForDate, handleTooltipClose, loadAvailability, rankingsPreview]);

  /*
   * Held in a ref as well, for the caller that cannot re-subscribe.
   *
   * `moreLinkClick` is handed to FullCalendar as an option, and a new function
   * identity there re-renders the grid - which would mean re-rendering every
   * cell in the month on every keystroke in the filters.
   */
  const openDayListRef = useRef(openDayList);
  openDayListRef.current = openDayList;

  /**
   * A click anywhere in a day cell opens that day's list, on every width.
   *
   * This is what the owner asked for: "on mobile tapping a date cell just
   * opens the events popout, can we have desktop behave that way instead of
   * having explicit (+) on each date?" It used to `return` unless `isMobile`,
   * which is why desktop needed a `+` in the corner of every cell.
   *
   * **A chip click is not a cell click**, and that is the library's doing
   * rather than ours: FullCalendar's `DateClicking` calls `isValidDateDownEl`
   * on the pointerdown target and declines anything inside `.fc-event`,
   * `.fc-more-link`, `a[data-navlink]` or `.fc-popover`. So a chip goes to
   * `eventClick`, the date number to `navLinkDayClick` and "+N more" to
   * `moreLinkClick`, each exactly once, with no `stopPropagation` anywhere.
   * (The `+` did need one - it was our own element, invisible to that test,
   * and on touch `dateClick` opened the list a second time behind it.)
   *
   * **Focus is not moved.** This used to `focus()` the cell's date number on
   * the way in, so that `DayEventsModal` - which hands focus back to whatever
   * had it - would land Escape on the day just opened rather than on `<body>`.
   * That is the bug the owner reported as "after clicking a calendar cell the
   * date is highlighted in like a box", and the measurement the old comment
   * rested on was taken at the wrong moment.
   *
   * Measured in Chromium, on the real grid, at 1280px and 390px: Chromium
   * decides `:focus-visible` for a *restored* focus from the gesture that
   * **dismissed** the dialog, not the one that opened it. So the ring was
   * absent at the instant of the click - which is all the old note checked -
   * and present as soon as the reader pressed Escape, on an ordinary cell, on
   * today's, and on an other-month one alike. Closing with the X or the
   * backdrop left no ring, which is why this survived review: the two mouse
   * dismissals that are themselves pointer gestures look correct.
   *
   * Knowing *how* the day was opened is therefore the only lever, and this is
   * the only place that knows. Rather than carry that fact into the dialog and
   * suppress the ring for one restore - an attribute with a lifetime, whose
   * failure mode is a keyboard reader with no visible focus - the focus move
   * simply goes. A pointer reader had focus nowhere, so there is nothing for
   * the dialog to restore and nothing to draw a ring on; a keyboard reader
   * focused the date number for real on the way in, so Escape returns them to
   * it with the ring intact, which is the case that needs it. The ring is left
   * entirely to the browser's own heuristic over focus the reader really
   * established, which is the direction that fails safe.
   *
   * The cost, stated plainly: a mouse reader who dismisses with Escape and
   * then presses Tab resumes at the top of the document rather than inside the
   * day they just looked at. That is where they were before they clicked, and
   * a focus position the reader never established is not one worth inventing.
   */
  const handleDateClick = useCallback((info: DateClickArg) => {
    if (getEventsForDate(info.date).length === 0) return;
    openDayList(info.date);
  }, [getEventsForDate, openDayList]);

  /**
   * The date number opens the same list - and is the keyboard route to it.
   *
   * `navLinks` is on at every width now (it used to be `isMobile`), which is
   * what makes the number a real control: FullCalendar gives it
   * `data-navlink`, `tabIndex: 0` and a keydown handler for Enter *and* Space.
   * Without it the number is an `<a>` with no `href` and no `tabindex`, which
   * is not focusable - verified in Chromium, where `focus()` on one leaves
   * `document.activeElement` on `<body>`.
   *
   * **Correcting the record on the chips while we are here.** Three comments
   * in this codebase said a FullCalendar chip is a `<div>` with no event `url`
   * and therefore unfocusable. In 6.1.19 it is an `<a tabindex="0">` with
   * FullCalendar's own Enter/Space handling, so a keyboard reader can already
   * reach a chip and open that event - measured in Chromium, where Enter on a
   * focused chip fires `eventClick` and opens the visit URL. What was *not*
   * reachable, and still would not be without this, is the day's **list**:
   * only that dialog holds the hover card's "Standings and roster" link, and
   * only it names the day and says how much is in it. So the date number is
   * the keyboard route to a day's events, not to its events one at a time.
   *
   * What the number does *not* get from FullCalendar is a usable name or a
   * sense of which days lead anywhere; see `applyDayAffordance`.
   */
  const handleNavLinkDayClick = useCallback((date: Date) => {
    openDayList(date);
  }, [openDayList]);

  /**
   * "+N more" opens the day list, on every width.
   *
   * It used to return `'popover'` on desktop and let FullCalendar draw its own
   * day list. That popover is gone, and deliberately: it was a second layout
   * for the same question, it only ever existed on the days that overflow, and
   * it was the sole reason the trophy had a `display: none` on the grid and a
   * carve-out to show it back again inside `.fc-popover`. One day list now,
   * from all three routes, which is also the only one with dialog semantics.
   *
   * The link **stays** even though the whole cell now opens the same dialog,
   * because it is not a rival door - it is a *count*. "+2 more" is the only
   * thing on the grid that says this cell is not showing everything it holds
   * and how much it is hiding, which is exactly the fact a reader needs before
   * deciding to open it.
   */
  const handleMoreLinkClick = useCallback((info: MoreLinkArg): string => {
    // `info.date` is a FullCalendar *date marker* - a Date whose UTC fields
    // carry the cell's wall-clock values - and this is the one callback that
    // hands one over unconverted. Rendered with local getters, a Nov 7 cell
    // headed its list "Fri, Nov 6" everywhere west of UTC. `dateClick` and
    // `navLinkDayClick` come from the interaction plugin already converted,
    // so they must be left exactly as they are. See lib/calendarDates.ts.
    openDayListRef.current(dateMarkerToLocalDate(info.date));
    // Never FullCalendar's own popover.
    return 'none';
  }, []);

  /**
   * An event chip's contents.
   *
   * Just the title. The trophy used to ride this too, because `eventContent`
   * was the only way into FullCalendar's "+N more" popover - that popover is
   * retired, and with it the `display: none` plus `.fc-popover` carve-out that
   * dance needed. The routes to an event's standings are the hover card's
   * footer and the day list's own trophies, both of which can actually be
   * clicked.
   */
  const renderEventContent = useCallback((arg: EventContentArg) => {
    return (
      <div className="fc-event-row">
        <div className="fc-event-title fc-sticky">{arg.event.title}</div>
      </div>
    );
  }, []);

  /**
   * How many events each day holds, so a cell can say so and know whether to
   * claim it is clickable at all.
   *
   * Counted once per set of displayed events rather than per cell: the answer
   * is needed for all 42 cells of a month whenever the events change, and 42
   * passes over the event list to count them is work for nothing. Keyed the
   * way `getEventsForDate` buckets, so a cell announcing "3 events" and the
   * list it opens cannot disagree.
   */
  const dayCounts = useMemo(() => dayEventCounts(displayEvents), [displayEvents]);

  /**
   * Say, on one day cell, whether it leads anywhere - and if so, to what.
   *
   * This replaced the `+` that used to sit in every cell's corner. The owner's
   * complaint was that desktop needed an explicit control for a gesture the
   * phone already had, so the gesture moved onto the whole cell and the mark
   * went away. What the mark was *also* doing, though, was being the only
   * keyboard route into a day's events and the only thing on the grid with an
   * accessible name - a whole-cell `dateClick` is neither - so both jobs had
   * to land somewhere. They land here, on the cell's own date number, which
   * `navLinks` has already made a focusable control with Enter/Space handling.
   *
   * Three things are set, and none of them is set twice:
   *
   * - **`aria-label`**, carrying the count and the date in full ("Show all 3
   *   events on Friday, November 7", `dayListLabel`). Without it the control's
   *   name is its own text, so a screen reader's control list reads a column
   *   of bare numerals with nothing to choose between them. The visible "7" is
   *   still *inside* the name, which is what WCAG's label-in-name wants - and
   *   it always will be, because the numeral is the day of the month and the
   *   label spells the date out with a numeric day.
   * - **`role="button"`**, because that is what it now is: it opens a dialog
   *   rather than going anywhere, and it answers Space as well as Enter.
   * - **`tabindex="-1"` on a day with no events**, so the tab order holds the
   *   days that lead somewhere and not all 42. `navLinks` makes every number
   *   tabbable and offers no per-cell say in it, so this is a correction after
   *   the fact rather than a setting.
   *
   * **Writing these by hand is safe, and the reason is specific.** Preact
   * only removes an attribute it had in its own previous props, and
   * FullCalendar's navlink props are `title`, `data-navlink`, `tabIndex`, `id`
   * and two handlers - so `role` and `aria-label` are ours alone, and
   * `tabIndex` is written only when its value *changes*, which between two
   * navlink renders it never does. Verified in Chromium: all three survive an
   * event change that re-renders the cell in place. A month change replaces
   * the cells outright, so the mount hook catches those.
   *
   * **The day comes off the cell's `data-date`, never out of a closure**, for
   * the case where FullCalendar re-renders in place and keeps the same `<td>`:
   * the mount hook does not fire again, and a captured `arg.date` would then
   * describe November from a December cell.
   */
  const applyDayAffordance = useCallback(
    (cell: HTMLElement) => {
      const dayString = cell.getAttribute('data-date');
      const date = dayString ? dayStringToLocalDate(dayString) : null;
      const count = date ? dayCounts.get(localDateKey(date)) ?? 0 : 0;
      const number = cell.querySelector<HTMLElement>('.fc-daygrid-day-number');
      cell.classList.toggle(DAY_HAS_EVENTS_CLASS, count > 0);
      if (!number) return;
      if (!date || count === 0) {
        number.removeAttribute('role');
        number.removeAttribute('aria-label');
        number.setAttribute('tabindex', '-1');
        return;
      }
      number.setAttribute('role', 'button');
      number.setAttribute('aria-label', dayListLabel(date, count));
      number.setAttribute('tabindex', '0');
    },
    [dayCounts]
  );

  const applyDayAffordanceRef = useRef(applyDayAffordance);
  applyDayAffordanceRef.current = applyDayAffordance;

  /*
   * Dress a cell the moment it exists.
   *
   * Stable identity, deliberately: handed to FullCalendar as an option, a new
   * function here re-renders every cell in the month, so the part that changes
   * rides a ref instead.
   */
  const handleDayCellDidMount = useCallback((arg: DayCellMountArg) => {
    applyDayAffordanceRef.current(arg.el);
  }, []);

  /**
   * Re-dress the cells already in the grid.
   *
   * The mount hook covers a cell that has just been created; this covers the
   * ones that were already there when the answer changed - a search landing, a
   * type filter, "show full events", or a month navigation that reused the
   * same cells with new dates. `applyDayAffordance` changes identity with the
   * counts, so this effect is keyed on exactly that, plus the visible range
   * for the case where the events are cached and only the dates moved.
   */
  useEffect(() => {
    const root = calendarWrapperRef.current;
    if (!root) return;
    root.querySelectorAll<HTMLElement>('.fc-daygrid-day').forEach(applyDayAffordance);
  }, [applyDayAffordance, visibleDateRange, active]);

  /**
   * What hovering a date number says, for a pointer that stops on one.
   *
   * The same sentence as the accessible name, so the two cannot drift, and
   * **empty** rather than FullCalendar's default "Go to November 7, 2025",
   * which describes a day view this calendar does not have. A day with no
   * events gets no tooltip at all: there is nothing to promise.
   *
   * A FullCalendar option, so it must keep one identity - a new function here
   * re-renders the whole month - and it therefore reads the counts off a ref.
   * The hint is recomputed whenever a cell renders, which is whenever the
   * events that changed the counts were drawn, so the ref is never behind.
   */
  const dayCountsRef = useRef(dayCounts);
  dayCountsRef.current = dayCounts;

  const navLinkHint = useCallback((_dateStr: string, date: Date): string => {
    const count = dayCountsRef.current.get(localDateKey(date)) ?? 0;
    return count === 0 ? '' : dayListLabel(date, count);
  }, []);

  const handleDayEventsClose = useCallback(() => {
    setDayEventsModal(null);
  }, []);

  const handleDayEventClick = useCallback((event: Event) => {
    if (!isMobile) {
      // The same thing a grid chip does with a click on desktop: the day list
      // is now a desktop surface too, and a row in it that opened a *hover*
      // card - positioned at wherever the pointer last was, over the dialog
      // the reader is looking at - would be answering a click with the one
      // affordance they had just worked around.
      window.open(`/api/events/${event.id}/visit`, '_blank');
      return;
    }
    // Keep day events modal open, just show tooltip on top
    setTooltipEvent(event);
  }, [isMobile]);

  // When closing tooltip, if day events modal is open, just close tooltip (go back to modal)
  // Set a brief disabled period to prevent touch events from also closing the modal
  const handleTooltipCloseWithModal = useCallback(() => {
    cancelTooltipClose();
    pointerOnCardRef.current = false;
    setTooltipEvent(null);
    // Disable modal backdrop clicks for 300ms to prevent touch event double-firing
    modalDisabledUntilRef.current = Date.now() + 300;
  }, [cancelTooltipClose]);

  // Callback to check if modal close should be disabled (checked at click time, not render time)
  const isModalCloseDisabled = useCallback(() => {
    return !!tooltipEvent || Date.now() < modalDisabledUntilRef.current;
  }, [tooltipEvent]);

  const handleEventMouseEnter = (info: EventHoveringArg) => {
    // Disable hover tooltip on mobile (tap-to-view handles it)
    if (isMobile) return;
    cancelTooltipClose();
    // A new chip means the pointer is on the grid, whatever the last card's
    // footer thought - and a card that was torn down with the pointer still
    // over it never got a `mouseleave` to say so.
    pointerOnCardRef.current = false;
    const eventData = info.event.extendedProps.event as Event;
    setTooltipEvent(eventData);
    setTooltipPosition({
      // Clamped so a chip in the last column does not put half the card - and
      // half its footer - over the side of the viewport. The cursor always
      // stays under the card; see clampCardX.
      x: clampCardX(
        info.jsEvent.clientX,
        HOVER_CARD_MAX_WIDTH,
        window.innerWidth,
        HOVER_CARD_VIEWPORT_MARGIN
      ),
      y: info.jsEvent.clientY,
    });
  };

  const handleEventMouseLeave = () => {
    // Disable hover tooltip on mobile (tap-to-view handles it)
    if (isMobile) return;
    scheduleTooltipClose();
  };

  // A hidden container has no measurable size, so FullCalendar needs to
  // re-measure when the Events tab comes back into view.
  useEffect(() => {
    if (active) {
      calendarRef.current?.getApi().updateSize();
    }
  }, [active]);

  // Leaving the section takes the hover card with it. This page is hidden
  // rather than unmounted on the way to Rankings, so a card left up by a
  // pointer that never got a `mouseleave` would be waiting, at last week's
  // coordinates, when the reader came back.
  useEffect(() => {
    if (!active) handleTooltipClose();
  }, [active, handleTooltipClose]);

  // Track visible date range for incremental fetching
  // Called on initial load and when navigating months
  const handleDatesSet = useCallback((dateInfo: DatesSetArg) => {
    // FullCalendar provides the actual visible date range
    const newStart = dateInfo.start;
    const newEnd = dateInfo.end;

    setVisibleDateRange(prev => {
      // Only update if the range actually changed (avoid unnecessary re-fetches)
      if (prev && prev.start.getTime() === newStart.getTime() && prev.end.getTime() === newEnd.getTime()) {
        return prev;
      }
      // Mark as user action if this is a navigation (not initial load)
      if (prev) {
        isUserSearchRef.current = true;
      }
      return { start: newStart, end: newEnd };
    });
  }, []);

  return (
    <div className="calendar-page">
      <div className="page-header">
        <EventFilters
          filters={stagedFilters}
          appliedFilters={appliedFilters}
          onFiltersChange={setStagedFilters}
          onSearch={handleSearch}
          availableFormats={EVENT_GROUPS}
          useKilometers={settings.useKilometers}
          showFullEvents={settings.showFullEvents}
          onToggleShowFullEvents={handleToggleShowFullEvents}
          currentLocationControl={currentLocationControl}
          onUseCurrentLocation={handleUseCurrentLocation}
        />
      </div>

      {error && (
        <div className="error-banner">
          {error}
        </div>
      )}

      {tooManyEvents && !error && (
        <div className="warning-banner">
          Warning: Too many events to display. Try reducing the search radius.
        </div>
      )}

      <div className="fc-wrapper" ref={calendarWrapperRef}>
        {loading && (
          <div className="loading-overlay">
            <div>Loading events...</div>
          </div>
        )}
        <div className="settings-container" ref={settingsRef}>
          <button
            className="share-button"
            onClick={handleShare}
            aria-label="Share"
            title="Share this search"
          >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor">
              <path d="M15 8a3 3 0 10-2.977-2.63l-4.94 2.47a3 3 0 100 4.319l4.94 2.47a3 3 0 10.895-1.789l-4.94-2.47a3.027 3.027 0 000-.74l4.94-2.47C13.456 7.68 14.19 8 15 8z" />
            </svg>
          </button>
          <button
            className="settings-button"
            onClick={() => setSettingsOpen(prev => !prev)}
            aria-label="Settings"
            title="Settings"
          >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M11.49 3.17c-.38-1.56-2.6-1.56-2.98 0a1.532 1.532 0 01-2.286.948c-1.372-.836-2.942.734-2.106 2.106.54.886.061 2.042-.947 2.287-1.561.379-1.561 2.6 0 2.978a1.532 1.532 0 01.947 2.287c-.836 1.372.734 2.942 2.106 2.106a1.532 1.532 0 012.287.947c.379 1.561 2.6 1.561 2.978 0a1.533 1.533 0 012.287-.947c1.372.836 2.942-.734 2.106-2.106a1.533 1.533 0 01.947-2.287c1.561-.379 1.561-2.6 0-2.978a1.532 1.532 0 01-.947-2.287c.836-1.372-.734-2.942-2.106-2.106a1.532 1.532 0 01-2.287-.947zM10 13a3 3 0 100-6 3 3 0 000 6z" clipRule="evenodd" />
            </svg>
          </button>
          {settingsOpen && (
            <div className="settings-popover">
              <div className="settings-header">Settings</div>
              <label className="settings-option">
                <span>Week starts on Monday</span>
                <input
                  type="checkbox"
                  checked={settings.weekStartsOnMonday}
                  onChange={handleToggleWeekStart}
                />
                <span className="toggle-switch" />
              </label>
              <label className="settings-option">
                <span>Use kilometers</span>
                <input
                  type="checkbox"
                  checked={settings.useKilometers}
                  onChange={handleToggleUnits}
                />
                <span className="toggle-switch" />
              </label>
            </div>
          )}
        </div>

        <FullCalendar
          ref={calendarRef}
          plugins={[dayGridPlugin, interactionPlugin]}
          initialView="dayGridMonth"
          events={calendarEvents}
          eventContent={renderEventContent}
          eventClick={handleEventClick}
          eventMouseEnter={handleEventMouseEnter}
          eventMouseLeave={handleEventMouseLeave}
          dayCellDidMount={handleDayCellDidMount}
          dateClick={handleDateClick}
          datesSet={handleDatesSet}
          validRange={{
            start: minDate,
            end: maxDate,
          }}
          fixedWeekCount={false}
          firstDay={settings.weekStartsOnMonday ? 1 : 0}
          dayMaxEventRows={3}
          moreLinkContent={(arg) => isMobile ? `+${arg.num}` : `+${arg.num} more`}
          moreLinkClick={handleMoreLinkClick}
          navLinks
          navLinkDayClick={handleNavLinkDayClick}
          navLinkHint={navLinkHint}
          customButtons={{
            updatingIndicator: {
              text: isRefreshing ? 'Updating...' : '',
            },
          }}
          headerToolbar={{
            left: 'prev,next today updatingIndicator',
            center: 'title',
            right: '',
          }}
          height="auto"
          eventDisplay="block"
          displayEventTime={false}
          eventOrder={(a: unknown, b: unknown) => {
            const aEvent = (a as { extendedProps?: { event?: Event } })?.extendedProps?.event;
            const bEvent = (b as { extendedProps?: { event?: Event } })?.extendedProps?.event;
            // Sort by start time, then by ID for stable ordering
            const aTime = aEvent?.startDate ? new Date(aEvent.startDate).getTime() : 0;
            const bTime = bEvent?.startDate ? new Date(bEvent.startDate).getTime() : 0;
            if (aTime !== bTime) return aTime - bTime;
            const aId = aEvent?.id || '';
            const bId = bEvent?.id || '';
            return aId.localeCompare(bId);
          }}
        />
      </div>

      {dayEventsModal && (
        <DayEventsModal
          date={dayEventsModal.date}
          events={dayEventsModal.events}
          onClose={handleDayEventsClose}
          onEventClick={handleDayEventClick}
          isCloseDisabled={isModalCloseDisabled}
          backdropDisabled={!!tooltipEvent}
          tournamentIds={tournamentIds}
        />
      )}

      {tooltipEvent && (
        <EventTooltip
          hasTournament={rankingsPreview && tournamentIds.has(tooltipEvent.externalId)}
          linkSearch={searchParams.toString()}
          event={tooltipEvent}
          position={tooltipPosition}
          isMobile={isMobile}
          onClose={dayEventsModal ? handleTooltipCloseWithModal : handleTooltipClose}
          onFooterEnter={handleFooterEnter}
          onFooterLeave={handleFooterLeave}
        />
      )}

      {toastMessage && (
        <div className="toast">
          {toastMessage}
        </div>
      )}
    </div>
  );
}

export default CalendarPage;
