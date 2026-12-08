import type { accountRequest } from "../../ui/external/account-api.js";
import type { Language } from "../../ui/workbenchI18n.js";
import { sandboxProjectKey } from "../project.js";
import { DemoCredentials } from "./credentials.js";
import { DemoDirectory } from "./directory.js";
import { DemoIntegrations } from "./integrations.js";
import { rejectDemoAction, type DemoRequest } from "./request.js";

export class SandboxAdmin {
  private readonly directory = new DemoDirectory();
  private readonly credentials = new DemoCredentials();
  private readonly integrations = new DemoIntegrations();
  private readonly listeners = new Set<() => void>();
  private home = this.homeAccount();

  get userId(): string { return this.directory.profile.id; }
  get sampleToken() { return this.credentials.sample; }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getHome = () => this.home;

  private homeAccount() {
    const { name, email } = this.directory.profile;
    return { name, email, memberCount: this.directory.memberCount };
  }

  readonly request = this.requestFor("en");

  requestFor(language: Language): typeof accountRequest {
    return async (path, schema, options = {}) => {
      options.signal?.throwIfAborted();
      const mockOrigin = "https://example.com";
      const url = new URL(path, mockOrigin);
      if (url.origin !== mockOrigin || !url.pathname.startsWith("/api/external/")) return rejectDemoAction();
      const request: DemoRequest = { ...options, method: options.method ?? "GET", query: url.searchParams, language };
      const [, , , area, resource, id, action, memberId] = url.pathname.split("/");
      const result = schema.parse(this.readOrWrite(area, resource, id, action, memberId, request));
      if (request.method !== "GET") {
        const updated = this.homeAccount();
        if (this.home.name !== updated.name || this.home.memberCount !== updated.memberCount) {
          this.home = updated;
          for (const listener of this.listeners) listener();
        }
      }
      return result;
    };
  }

  private readOrWrite(area: string | undefined, resource: string | undefined, id: string | undefined, action: string | undefined,
    memberId: string | undefined, request: DemoRequest): unknown {
    if (area === "me") {
      if (!resource) return request.method === "GET" ? this.directory.profile : this.directory.editProfile(request);
      if (resource === "tokens" || resource === "devices") return this.credentials.request(resource, id, request);
    }
    if (area !== "admin") return rejectDemoAction();
    switch (resource) {
      case "roles": return this.directory.roles(id, request);
      case "users": return this.directory.people(id, action, request);
      case "invitations": return this.directory.invitations(id, action, request);
      case "git-profiles": return this.integrations.profiles(id, action, request);
      case "smtp": return this.integrations.smtp(id, request);
      case "projects":
        if (!id) return this.directory.projects(request);
        if (id !== sandboxProjectKey) return rejectDemoAction("missing_reference");
        if (action === "members") return this.directory.members(memberId, request);
        if (action === "candidates") return this.directory.candidates(request);
        if (action === "git-binding") return this.integrations.binding(request);
        break;
    }
    return rejectDemoAction();
  }
}
