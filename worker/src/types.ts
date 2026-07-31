export type MediaKind = "image" | "video";

export interface MediaRecord {
  checksum: string;
  contentType: string;
  etag: string;
  key: string;
  mediaKind: MediaKind;
  size: number;
  uploadedAt: string;
  url: string;
  workflowId: string;
}

export interface MediaEvent {
  event_id: string;
  event_type: "image.uploaded" | "image.duplicate" | "video.uploaded" | "video.duplicate";
  image_key: string;
  public_url: string;
  content_type: string;
  checksum: string;
  size: number;
  uploaded_at: string;
  workflow_id: string;
  duplicate: boolean;
  attempt: number;
}

export interface CatalogWorkflowParams extends MediaRecord {}
