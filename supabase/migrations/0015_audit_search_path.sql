-- Pin the append-only guard's search_path (Supabase advisor: function_search_path_mutable).
alter function public.audit_append_only() set search_path = '';
