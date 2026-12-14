CREATE TABLE reminder_preferences (
    client_id TEXT PRIMARY KEY,
    morning_time TEXT NOT NULL DEFAULT '07:00',
    evening_time TEXT NOT NULL DEFAULT '20:00',
    morning_days TEXT NOT NULL DEFAULT '[1,2,3,4,5]',
    evening_days TEXT NOT NULL DEFAULT '[1,2,3,4,5]',
    updated_at TEXT NOT NULL
);

CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    subscription_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX idx_push_subscriptions_client
ON push_subscriptions(client_id);

CREATE TABLE sent_reminders (
    client_id TEXT NOT NULL,
    reminder_date TEXT NOT NULL,
    reminder_type TEXT NOT NULL
        CHECK (reminder_type IN ('morning', 'evening')),
    PRIMARY KEY (
        client_id,
        reminder_date,
        reminder_type
    )
);
