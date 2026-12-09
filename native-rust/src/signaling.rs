use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

const DATABASE_URL: &str =
    "https://stream-togethers-default-rtdb.asia-southeast1.firebasedatabase.app";
const TURN_WORKER_URL: &str = "https://stream-together.shadowvnn123.workers.dev";
const PEER_PRESENCE_TIMEOUT_MS: u64 = 30_000;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerRole {
    Streamer,
    Viewer,
}

impl PeerRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Streamer => "streamer",
            Self::Viewer => "viewer",
        }
    }

    pub fn opposite(self) -> Self {
        match self {
            Self::Streamer => Self::Viewer,
            Self::Viewer => Self::Streamer,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PeerPresence {
    pub uid: String,
    pub name: String,
    pub role: PeerRole,
    #[serde(rename = "lastSeen")]
    #[serde(default)]
    pub last_seen: u64,
}

impl PeerPresence {
    fn is_active_at(&self, now_ms: u64) -> bool {
        self.last_seen > 0 && now_ms.saturating_sub(self.last_seen) <= PEER_PRESENCE_TIMEOUT_MS
    }
}

#[derive(Clone)]
pub struct FirebaseSignaling {
    client: reqwest::Client,
    room_id: String,
    uid: String,
}

impl FirebaseSignaling {
    pub fn new(room_id: String, uid: String) -> Result<Self, String> {
        validate_room_id(&room_id)?;
        Ok(Self {
            client: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(8))
                .build()
                .map_err(|error| format!("Could not create the signaling HTTP client: {error}"))?,
            room_id,
            uid,
        })
    }

    pub async fn update_presence(&self, name: &str, role: PeerRole) -> Result<(), String> {
        let presence = PeerPresence {
            uid: self.uid.clone(),
            name: name.to_owned(),
            role,
            last_seen: unix_timestamp_ms(),
        };
        let response = self
            .client
            .put(self.path(&format!("peers/{}.json", self.uid)))
            .json(&presence)
            .send()
            .await
            .map_err(|error| format!("Could not publish room presence: {error}"))?;
        check_response(response, "publish room presence").await
    }

    pub async fn peers(&self) -> Result<Vec<PeerPresence>, String> {
        let response = self
            .client
            .get(self.path("peers.json"))
            .send()
            .await
            .map_err(|error| format!("Could not read room members: {error}"))?;
        let response = response
            .error_for_status()
            .map_err(|error| format!("Could not read room members: {error}"))?;
        let peers: Option<BTreeMap<String, PeerPresence>> = response
            .json()
            .await
            .map_err(|error| format!("Could not parse room member data: {error}"))?;
        let now_ms = unix_timestamp_ms();
        Ok(peers
            .unwrap_or_default()
            .into_values()
            .filter(|peer| peer.is_active_at(now_ms))
            .collect())
    }

    pub async fn ice_servers(
        &self,
    ) -> (Vec<rtc::peer_connection::transport::RTCIceServer>, String) {
        let mut fallback = vec![
            ice_server(vec!["stun:stun.cloudflare.com:3478".to_owned()], "", ""),
            ice_server(vec!["stun:stun.l.google.com:19302".to_owned()], "", ""),
            ice_server(
                vec![
                    "turn:relay.metered.ca:80".to_owned(),
                    "turn:relay.metered.ca:443".to_owned(),
                    "turn:relay.metered.ca:443?transport=tcp".to_owned(),
                ],
                "openrelayproject",
                "openrelayproject",
            ),
        ];

        match self.client.get(TURN_WORKER_URL).send().await {
            Ok(response) if response.status().is_success() => {
                match response.json::<serde_json::Value>().await {
                    Ok(value) => {
                        let servers = parse_ice_servers(&value);
                        if servers.is_empty() {
                            (
                                fallback,
                                "Cloudflare TURN unavailable; using public STUN/OpenRelay."
                                    .to_owned(),
                            )
                        } else {
                            fallback.splice(0..0, servers);
                            (
                                fallback,
                                "Cloudflare TURN and public STUN enabled.".to_owned(),
                            )
                        }
                    }
                    Err(error) => (
                        fallback,
                        format!("Could not parse Cloudflare TURN; using fallback ICE: {error}"),
                    ),
                }
            }
            Ok(response) => (
                fallback,
                format!(
                    "Cloudflare TURN returned HTTP {}; using fallback ICE.",
                    response.status()
                ),
            ),
            Err(error) => (
                fallback,
                format!("Cloudflare TURN request failed; using fallback ICE: {error}"),
            ),
        }
    }

    pub async fn write_description(
        &self,
        pair_id: &str,
        kind: &str,
        description: &rtc::peer_connection::sdp::RTCSessionDescription,
    ) -> Result<(), String> {
        let mut value = serde_json::to_value(description)
            .map_err(|error| format!("Could not serialize WebRTC {kind}: {error}"))?;
        value["sender"] = serde_json::Value::String(self.uid.clone());
        value["timestamp"] = serde_json::Value::from(unix_timestamp_ms());
        let response = self
            .client
            .put(self.path(&format!("signals/{pair_id}/{kind}.json")))
            .json(&value)
            .send()
            .await
            .map_err(|error| format!("Could not send WebRTC {kind}: {error}"))?;
        check_response(response, &format!("send WebRTC {kind}")).await
    }

    pub async fn read_description(
        &self,
        pair_id: &str,
        kind: &str,
    ) -> Result<Option<rtc::peer_connection::sdp::RTCSessionDescription>, String> {
        let response = self
            .client
            .get(self.path(&format!("signals/{pair_id}/{kind}.json")))
            .send()
            .await
            .map_err(|error| format!("Could not read WebRTC {kind}: {error}"))?;
        let response = response
            .error_for_status()
            .map_err(|error| format!("Could not read WebRTC {kind}: {error}"))?;
        let value: Option<serde_json::Value> = response
            .json()
            .await
            .map_err(|error| format!("Could not parse WebRTC {kind}: {error}"))?;
        value
            .filter(|value| {
                value.get("sender").and_then(serde_json::Value::as_str) != Some(&self.uid)
            })
            .map(serde_json::from_value)
            .transpose()
            .map_err(|error| format!("Could not decode WebRTC {kind}: {error}"))
    }

    pub async fn delete_pair(&self, pair_id: &str) -> Result<(), String> {
        let response = self
            .client
            .delete(self.path(&format!("signals/{pair_id}.json")))
            .send()
            .await
            .map_err(|error| format!("Could not clear the room's WebRTC signals: {error}"))?;
        check_response(response, "clear WebRTC signals").await
    }

    pub async fn leave(&self) -> Result<(), String> {
        let response = self
            .client
            .delete(self.path(&format!("peers/{}.json", self.uid)))
            .send()
            .await
            .map_err(|error| format!("Could not leave the room: {error}"))?;
        check_response(response, "leave room").await
    }

    fn path(&self, suffix: &str) -> String {
        format!("{DATABASE_URL}/rooms/{}/{suffix}", self.room_id)
    }
}

pub fn validate_room_id(room_id: &str) -> Result<(), String> {
    let valid_length = (4..=50).contains(&room_id.len());
    let valid_characters = room_id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'));
    if !valid_length || !valid_characters {
        return Err(
            "Room ID must be 4–50 characters and contain only letters, numbers, '-' or '_' ."
                .to_owned(),
        );
    }
    Ok(())
}

pub fn pair_id(uid_a: &str, uid_b: &str) -> String {
    if uid_a < uid_b {
        format!("{uid_a}__{uid_b}")
    } else {
        format!("{uid_b}__{uid_a}")
    }
}

async fn check_response(response: reqwest::Response, action: &str) -> Result<(), String> {
    let status = response.status();
    if status.is_success() {
        return Ok(());
    }
    let body = response.text().await.unwrap_or_default();
    Err(format!(
        "Firebase could not {action} (HTTP {status}): {}",
        body.trim()
    ))
}

fn unix_timestamp_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn parse_ice_servers(
    value: &serde_json::Value,
) -> Vec<rtc::peer_connection::transport::RTCIceServer> {
    let Some(servers) = value.get("iceServers") else {
        return Vec::new();
    };
    let servers = match servers {
        serde_json::Value::Array(servers) => servers.iter().collect::<Vec<_>>(),
        serde_json::Value::Object(_) => vec![servers],
        _ => return Vec::new(),
    };
    servers
        .into_iter()
        .filter_map(|server| {
            let urls = match server.get("urls")? {
                serde_json::Value::String(url) => vec![url.clone()],
                serde_json::Value::Array(urls) => urls
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .map(str::to_owned)
                    .collect(),
                _ => return None,
            };
            if urls.is_empty() {
                return None;
            }
            Some(ice_server(
                urls,
                server
                    .get("username")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default(),
                server
                    .get("credential")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default(),
            ))
        })
        .collect()
}

fn ice_server(
    urls: Vec<String>,
    username: &str,
    credential: &str,
) -> rtc::peer_connection::transport::RTCIceServer {
    rtc::peer_connection::transport::RTCIceServer {
        urls,
        username: username.to_owned(),
        credential: credential.to_owned(),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::{PeerPresence, PeerRole, pair_id, validate_room_id};

    #[test]
    fn validates_room_ids_for_database_paths() {
        assert!(validate_room_id("game-night_2").is_ok());
        assert!(validate_room_id("abc").is_err());
        assert!(validate_room_id("room/name").is_err());
        assert!(validate_room_id(&"r".repeat(51)).is_err());
    }

    #[test]
    fn builds_symmetric_pair_ids() {
        assert_eq!(pair_id("aaa", "bbb"), "aaa__bbb");
        assert_eq!(pair_id("bbb", "aaa"), "aaa__bbb");
    }

    #[test]
    fn peer_roles_have_an_opposite() {
        assert_eq!(PeerRole::Streamer.opposite(), PeerRole::Viewer);
        assert_eq!(PeerRole::Viewer.opposite(), PeerRole::Streamer);
    }

    #[test]
    fn ignores_expired_or_missing_peer_heartbeats() {
        let peer = PeerPresence {
            uid: "peer".to_owned(),
            name: "Viewer".to_owned(),
            role: PeerRole::Viewer,
            last_seen: 70_000,
        };
        assert!(peer.is_active_at(100_000));
        assert!(!peer.is_active_at(100_001));

        let stale_peer = PeerPresence {
            last_seen: 0,
            ..peer
        };
        assert!(!stale_peer.is_active_at(100_000));
    }
}
