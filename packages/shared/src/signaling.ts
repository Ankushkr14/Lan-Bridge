export interface PeerSummary {
  peerId: string;
  deviceId: string;
  deviceName: string;
}

export type SignalMessage =
  | { type: "HELLO"; deviceId: string; deviceName: string }
  | { type: "KEEPALIVE" }
  | { type: "WELCOME"; peerId: string; lobbyPeers: PeerSummary[] }
  | { type: "LOBBY_UPDATE"; peers: PeerSummary[] }
  | { type: "CREATE_ROOM" }
  | { type: "ROOM_CREATED"; roomCode: string }
  | { type: "ROOM_JOINED"; roomCode: string }
  | { type: "ROOM_ERROR"; message: string }
  | { type: "ROOM_EXPIRED"; message: string }
  | { type: "JOIN_ROOM"; roomCode: string }
  | { type: "PEER_JOINED_ROOM"; peer: PeerSummary }
  | { type: "SDP_OFFER"; targetPeerId: string; fromPeerId?: string; sdp: RTCSessionDescriptionInit }
  | { type: "SDP_ANSWER"; targetPeerId: string; fromPeerId?: string; sdp: RTCSessionDescriptionInit }
  | { type: "ICE_CANDIDATE"; targetPeerId: string; fromPeerId?: string; candidate: RTCIceCandidateInit }
  | { type: "PEER_LEFT"; peerId: string };