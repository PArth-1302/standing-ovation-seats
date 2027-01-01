export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "17.2"
  }
  public: {
    Tables: {
      events: {
        Row: {
          created_at: string
          hold_seconds: number
          id: string
          max_seats_per_hold: number
          name: string
          starts_at: string
          venue: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          hold_seconds?: number
          id?: string
          max_seats_per_hold?: number
          name: string
          starts_at: string
          venue: string
        }
        Update: {
          created_at?: string
          hold_seconds?: number
          id?: string
          max_seats_per_hold?: number
          name?: string
          starts_at?: string
          venue?: string
        }
        Relationships: []
      }
      holds: {
        Row: {
          amount_cents: number
          created_at: string
          event_id: string
          expires_at: string
          id: string
          payment_key: string | null
          request_key: string | null
          seat_count: number
          status: string
        }
        ComputedFields: never
        Insert: {
          amount_cents: number
          created_at?: string
          event_id: string
          expires_at: string
          id?: string
          payment_key?: string | null
          request_key?: string | null
          seat_count: number
          status?: string
        }
        Update: {
          amount_cents?: number
          created_at?: string
          event_id?: string
          expires_at?: string
          id?: string
          payment_key?: string | null
          request_key?: string | null
          seat_count?: number
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "holds_event_id_fkey"
            columns: ["event_id"]
            isOneToOne: false
            referencedRelation: "events"
            referencedColumns: ["id"]
          },
        ]
      }
      orders: {
        Row: {
          amount_cents: number
          buyer_email: string
          created_at: string
          event_id: string
          hold_id: string
          id: string
          payment_ref: string
        }
        ComputedFields: never
        Insert: {
          amount_cents: number
          buyer_email: string
          created_at?: string
          event_id: string
          hold_id: string
          id?: string
          payment_ref: string
        }
        Update: {
          amount_cents?: number
          buyer_email?: string
          created_at?: string
          event_id?: string
          hold_id?: string
          id?: string
          payment_ref?: string
        }
        Relationships: [
          {
            foreignKeyName: "orders_event_id_fkey"
            columns: ["event_id"]
            isOneToOne: false
            referencedRelation: "events"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_hold_id_fkey"
            columns: ["hold_id"]
            isOneToOne: true
            referencedRelation: "holds"
            referencedColumns: ["id"]
          },
        ]
      }
      payments: {
        Row: {
          amount_cents: number
          created_at: string
          gateway_status: string
          hold_id: string
          id: string
          idempotency_key: string
          provider_ref: string | null
          refund_ref: string | null
          refunded_at: string | null
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          amount_cents: number
          created_at?: string
          gateway_status?: string
          hold_id: string
          id?: string
          idempotency_key: string
          provider_ref?: string | null
          refund_ref?: string | null
          refunded_at?: string | null
          status?: string
          updated_at?: string
        }
        Update: {
          amount_cents?: number
          created_at?: string
          gateway_status?: string
          hold_id?: string
          id?: string
          idempotency_key?: string
          provider_ref?: string | null
          refund_ref?: string | null
          refunded_at?: string | null
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "payments_hold_id_fkey"
            columns: ["hold_id"]
            isOneToOne: false
            referencedRelation: "holds"
            referencedColumns: ["id"]
          },
        ]
      }
      seats: {
        Row: {
          event_id: string
          held_until: string | null
          hold_id: string | null
          id: number
          order_id: string | null
          price_cents: number
          row_label: string
          seat_number: number
          section: string
          status: string
        }
        ComputedFields: never
        Insert: {
          event_id: string
          held_until?: string | null
          hold_id?: string | null
          id?: never
          order_id?: string | null
          price_cents: number
          row_label: string
          seat_number: number
          section: string
          status?: string
        }
        Update: {
          event_id?: string
          held_until?: string | null
          hold_id?: string | null
          id?: never
          order_id?: string | null
          price_cents?: number
          row_label?: string
          seat_number?: number
          section?: string
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "seats_event_id_fkey"
            columns: ["event_id"]
            isOneToOne: false
            referencedRelation: "events"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "seats_hold_id_fkey"
            columns: ["hold_id"]
            isOneToOne: false
            referencedRelation: "holds"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "seats_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      begin_payment: {
        Args: { p_hold: string; p_idempotency_key: string }
        Returns: Json
      }
      complete_payment: {
        Args: {
          p_email: string
          p_hold: string
          p_idempotency_key: string
          p_provider_ref: string
          p_success: boolean
        }
        Returns: Json
      }
      confirm_demo_refund: {
        Args: { p_hold: string; p_key: string; p_ref: string }
        Returns: Json
      }
      demo_charge: {
        Args: { p_declined: boolean; p_hold: string; p_key: string }
        Returns: Json
      }
      get_hold: { Args: { p_hold: string }; Returns: Json }
      get_hold_by_request: { Args: { p_request: string }; Returns: Json }
      get_payment_attempt: {
        Args: { p_hold: string; p_key: string }
        Returns: Json
      }
      get_seat_map: { Args: { p_event: string }; Returns: Json }
      hold_seats: {
        Args: { p_event: string; p_hold_seconds?: number; p_seat_ids: number[] }
        Returns: Json
      }
      hold_seats_retry: {
        Args: { p_event: string; p_request_key: string; p_seat_ids: number[] }
        Returns: Json
      }
      record_payment_unknown: {
        Args: { p_hold: string; p_key: string }
        Returns: Json
      }
      release_hold: { Args: { p_hold: string }; Returns: Json }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {},
  },
} as const
