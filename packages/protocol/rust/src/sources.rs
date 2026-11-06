//! GitHub as a Source (docs/M4-PLAN.md §1.9): a signed webhook opens a work item; a human starts it.

use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};
use ts_rs::TS;

use crate::ids::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum GithubEvent {
    IssueComment,
    PullRequestReviewComment,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum WorkItemState {
    Open,
    Dismissed,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct WorkItem {
    pub id: WorkItemId,
    pub source: SourceName,
    pub event: GithubEvent,
    pub repo: String,
    #[ts(type = "number")]
    pub number: u64,
    pub title: String,
    /// The comment's `html_url`.
    pub url: String,
    pub author: String,
    /// The comment body after the trigger, at most 16 KiB.
    pub body: String,
    pub delivery: String,
    #[serde(deserialize_with = "rfc3339")]
    pub created_at: String,
    pub state: WorkItemState,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum WebhookIgnored {
    Event,
    Action,
    Repo,
    Trigger,
    Author,
    Duplicate,
}

#[derive(Clone, Debug, PartialEq, TS)]
#[ts(export, type = "{ accepted: true; work_item: WorkItemId } | { accepted: false; ignored: WebhookIgnored }")]
pub enum WebhookOutcome {
    Accepted { work_item: WorkItemId },
    Ignored { ignored: WebhookIgnored },
}

impl Serialize for WebhookOutcome {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Accepted { work_item } => serde_json::json!({ "accepted": true, "work_item": work_item }),
            Self::Ignored { ignored } => serde_json::json!({ "accepted": false, "ignored": ignored }),
        }
        .serialize(s)
    }
}

impl<'de> Deserialize<'de> for WebhookOutcome {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let mut o = Map::<String, Value>::deserialize(d)?;
        let take = |o: &mut Map<String, Value>, k: &str| o.remove(k).ok_or_else(|| D::Error::custom(format!("missing {k}")));
        match o.remove("accepted") {
            Some(Value::Bool(true)) => Ok(Self::Accepted { work_item: serde_json::from_value(take(&mut o, "work_item")?).map_err(D::Error::custom)? }),
            Some(Value::Bool(false)) => Ok(Self::Ignored { ignored: serde_json::from_value(take(&mut o, "ignored")?).map_err(D::Error::custom)? }),
            _ => Err(D::Error::custom("accepted must be true or false")),
        }
    }
}

crate::object_only!(WorkItem);
