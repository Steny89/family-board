import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { SUPABASE_URL, SUPABASE_ANON_KEY, isConfigured } from '../config';

export const supabase: SupabaseClient | null = isConfigured
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: true, autoRefreshToken: true },
    })
  : null;

export interface Member {
  id: string;
  household_id: string;
  display_name: string;
  color: string;
  auth_user_id: string | null;
  is_child: boolean;
}

export type AssigneeGroup =
  | 'mom_or_dad' | 'mom_or_sereane' | 'dad_or_sereane'
  | 'mom_and_dad' | 'mom_and_sereane' | 'dad_and_sereane' | 'everyone';

export interface Item {
  id: string;
  household_id: string;
  title: string;
  notes: string;
  status: 'todo' | 'doing' | 'question' | 'waiting' | 'done';
  category: 'project' | 'fix' | 'buy' | 'errand' | 'chore' | 'homework';
  assignee_member_id: string | null;
  // Combo assignees (migration-assignee-groups.sql). Null + null member
  // is the legacy encoding of 'mom_or_dad'.
  assignee_group?: AssigneeGroup | null;
  created_by_member_id: string | null;
  due_date: string | null;
  // Due-banner reminder (migration-show-reminder.sql). Absent until
  // that migration runs; treat absent as true (reminder on).
  show_reminder?: boolean;
  flagged: boolean;
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  daily: boolean;
  repeat_type?: 'none'|'daily'|'weekly'|'monthly' | null;
  repeat_weekday?: number | null;
  // Multi-day weekly (migration-repeat-weekdays.sql). Absent until it
  // runs; repeat_weekday (first selected day) is the fallback.
  repeat_weekdays?: number[] | null;
  repeat_monthday?: number | null;
  streak: number;
  times_done: number;
  last_done_date: string | null;
  sort_order: number;
  // Stable display number (migration-task-numbers.sql). Absent until
  // that migration runs; the app then derives it from creation order.
  task_number?: number | null;
  created_at: string;
  updated_at: string;
}

// Internal calendar (migration-calendar.sql). Google-mirrored rows are
// source='google' (read-only in UI/RLS); board-added rows are 'local'.
// All-day start_at/end_at sit at 12:00 UTC on the date, end exclusive.
export interface CalendarEvent {
  id: string;
  household_id: string;
  google_event_id: string;
  title: string;
  start_at: string;
  end_at: string;
  all_day: boolean;
  location: string;
  description: string;
  source: 'google' | 'local';
  created_at: string;
  updated_at: string;
}

export interface CalendarSync {
  household_id: string;
  last_synced_at: string | null;
  sync_requested_at: string | null;
  sync_requested_by_member_id: string | null;
  updated_at: string;
}

export interface BoardComment {
  id: string;
  item_id: string;
  household_id: string;
  author_member_id: string | null;
  parent_id: string | null;
  body: string;
  created_at: string;
}
