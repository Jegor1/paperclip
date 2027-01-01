import { isAgentAddressedVerificationChange, type Approval, type ApprovalComment, type Issue } from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

export const approvalsApi = {
  // Coda del board: le modifiche della Verifica indirizzate a un agente restano fuori anche se un
  // server più vecchio le restituisce (AGE-6372).
  list: (companyId: string, status?: string, options?: RequestOptions) =>
    api
      .get<Approval[]>(
        `/companies/${companyId}/approvals${status ? `?status=${encodeURIComponent(status)}` : ""}`,
        options,
      )
      .then((rows) => rows.filter((approval) => !isAgentAddressedVerificationChange(approval))),
  create: (companyId: string, data: Record<string, unknown>) =>
    api.post<Approval>(`/companies/${companyId}/approvals`, data),
  get: (id: string) => api.get<Approval>(`/approvals/${id}`),
  approve: (id: string, decisionNote?: string) =>
    api.post<Approval>(`/approvals/${id}/approve`, { decisionNote }),
  reject: (id: string, decisionNote?: string) =>
    api.post<Approval>(`/approvals/${id}/reject`, { decisionNote }),
  requestRevision: (id: string, decisionNote?: string) =>
    api.post<Approval>(`/approvals/${id}/request-revision`, { decisionNote }),
  /** Withdraw an out-of-date approval. It never approves; the gate stays closed. */
  cancel: (id: string, reason?: string) =>
    api.post<Approval>(`/approvals/${id}/cancel`, { reason }),
  resubmit: (id: string, payload?: Record<string, unknown>) =>
    api.post<Approval>(`/approvals/${id}/resubmit`, { payload }),
  listComments: (id: string) => api.get<ApprovalComment[]>(`/approvals/${id}/comments`),
  addComment: (id: string, body: string) =>
    api.post<ApprovalComment>(`/approvals/${id}/comments`, { body }),
  listIssues: (id: string) => api.get<Issue[]>(`/approvals/${id}/issues`),
  // Modifica della Verifica: decisione dedicata con motivazione, non approve/reject generici (AGE-6372).
  decideVerificationChange: (
    issueId: string,
    requestId: string,
    data: { decisione: "approva" | "respingi"; motivazione: string },
  ) => api.post<Record<string, unknown>>(`/issues/${issueId}/verifica/richieste/${requestId}/decisione`, data),
};
