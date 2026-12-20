export interface Heartbeat {
  entity: string;
  type: "file" | "app";
  category: "coding" | "ai coding" | "building" | "running tests" | "writing docs" | "debugging";
  time: number;
  project?: string;
  branch?: string;
  project_root_count?: number;
  language?: string;
  dependencies?: string[];
  lines?: number;
  is_write?: boolean;
  ai_model?: string;
  ai_session?: string;
  ai_input_tokens?: number;
  ai_cached_input_tokens?: number;
  ai_output_tokens?: number;
  ai_prompt_length?: number;
  ai_line_changes?: number;
  line_additions?: number;
  line_deletions?: number;
  ai_subscription_plan?: string;
  user_agent: string;
}
/** modelProvider is local display metadata; transport sends only heartbeat. */
export interface RecordEntry { id: string; heartbeat: Heartbeat; modelProvider?: string }
export type Log = (message: string) => void;
