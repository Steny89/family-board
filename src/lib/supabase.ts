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

export interface Item {
  id: string;
  household_id: string;
  title: string;
  notes: string;
  status: 'todo' | 'doing' | 'question' | 'waiting' | 'done';
  category: 'project' | 'fix' | 'buy' | 'errand' | 'chore';
  assignee_member_id: string | null;
  created_by_member_id: string | null;
  due_date: string | null;
  flagged: boolean;
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  daily: boolean;
  streak: number;
  times_done: number;
  last_done_date: string | null;
  sort_order: number;
  created_at: string;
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
