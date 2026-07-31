export interface ImageRecord {
  checksum: string;
  contentType: string;
  etag: string;
  key: string;
  size: number;
  uploadedAt: string;
  url: string;
  workflowId: string;
}

export interface ImageEvent {
  event_id: string;
  event_type: "image.uploaded" | "image.duplicate";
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

export interface CatalogWorkflowParams extends ImageRecord {}
