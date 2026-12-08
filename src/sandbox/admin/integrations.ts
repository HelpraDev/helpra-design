import { browserUuid } from '../../shared/browser-uuid.js';
import {
  gitBindingInputSchema, gitProfileInputSchema, smtpSaveSchema, smtpTestSchema,
  type GitBindingView, type GitBranch, type GitProfile, type GitRepository, type SmtpView,
} from "../../contracts/external-integrations.js";
import { demoInput, matchVersion, rejectDemoAction, type DemoRequest } from "./request.js";

const sampleRepository: GitRepository = { id: "1", path: "demo/design", defaultBranch: "main", archived: false, permission: "write" };
const sampleBranch: GitBranch = { name: "main", oid: "1".repeat(40), protected: false, permission: "write" };
const sampleProfile: GitProfile = {
  id: "40000000-0000-4000-8000-000000000001", label: "Demo Git", provider: "gitlab", baseOrigin: "https://git.example.com",
  hasSecret: false, verification: "verified", verifiedAt: "2026-01-15T12:00:00.000Z", account: "demo", tokenPermission: "write",
  bindingCount: 1, version: 1,
};
const initialBinding: GitBindingView = { version: 1, binding: {
  profileId: sampleProfile.id, profileLabel: sampleProfile.label, repositoryId: sampleRepository.id, repositoryPath: sampleRepository.path,
  branch: sampleBranch.name, subdir: "design", sync: "saved", pending: 0,
  expectedRemoteOid: sampleBranch.oid, lastCommitOid: null, errorCode: null,
} };

export class DemoIntegrations {
  private readonly gitProfiles = new Map<string, GitProfile>([[sampleProfile.id, sampleProfile]]);
  private projectBinding = initialBinding;
  private mail: SmtpView = {
    enabled: false, hasSecret: false, verification: "unverified", version: 1,
    settings: { host: "smtp.example.com", port: 587, tlsPolicy: "starttls", login: "", from: "demo-mail@helpra.app" },
  };

  private profile(id: string): GitProfile {
    return this.gitProfiles.get(id) ?? rejectDemoAction("missing_reference");
  }

  private profileView(profile: GitProfile): GitProfile {
    return { ...profile, bindingCount: Number(this.projectBinding.binding?.profileId === profile.id) };
  }

  private saveProfile(request: DemoRequest, before?: GitProfile): GitProfile {
    const { label, provider, baseOrigin } = demoInput(gitProfileInputSchema, request.body);
    const duplicate = [...this.gitProfiles.values()].some(item => item !== before && item.label.toLowerCase() === label.toLowerCase());
    if (duplicate) return rejectDemoAction("git_profile_label_conflict");
    if (before && this.projectBinding.binding?.profileId === before.id) {
      if (before.baseOrigin !== baseOrigin || before.provider !== provider) return rejectDemoAction("git_profile_in_use_conflict");
      this.projectBinding = { ...this.projectBinding, binding: { ...this.projectBinding.binding, profileLabel: label } };
    }
    const saved: GitProfile = {
      ...sampleProfile, id: before?.id ?? browserUuid(), label, provider, baseOrigin, version: (before?.version ?? 0) + 1,
      verifiedAt: new Date().toISOString(),
    };
    this.gitProfiles.set(saved.id, saved);
    return this.profileView(saved);
  }

  profiles(id: string | undefined, action: string | undefined, request: DemoRequest) {
    if (!id && request.method === "GET") return [...this.gitProfiles.values()].map(profile => this.profileView(profile));
    if (!id && request.method === "POST") return this.saveProfile(request);
    if (!id) return rejectDemoAction();
    const profile = this.profile(id);
    if (action === "repositories" && request.method === "GET") return { items: [sampleRepository], nextPage: null };
    if (action === "branches" && request.method === "GET") {
      return { items: [sampleBranch], nextPage: null };
    }
    matchVersion(request, profile);
    if (action === "verify" && request.method === "POST") {
      const verified = { ...profile, verifiedAt: new Date().toISOString(), version: profile.version + 1 };
      this.gitProfiles.set(profile.id, verified);
      return this.profileView(verified);
    }
    if (!action && request.method === "PATCH") return this.saveProfile(request, profile);
    if (!action && request.method === "DELETE") {
      if (this.projectBinding.binding?.profileId === id) return rejectDemoAction("git_profile_in_use_conflict");
      this.gitProfiles.delete(id);
      return null;
    }
    return rejectDemoAction();
  }

  binding(request: DemoRequest): GitBindingView {
    const view = this.projectBinding;
    if (request.method === "GET") return view;
    matchVersion(request, view);
    if (request.method === "DELETE") {
      this.projectBinding = { version: view.version + 1, binding: null };
    } else if (request.method === "PUT") {
      const input = demoInput(gitBindingInputSchema, request.body);
      const profile = this.profile(input.profileId);
      if (input.repositoryId !== sampleRepository.id || input.repositoryPath !== sampleRepository.path || input.branch !== sampleBranch.name) {
        return rejectDemoAction("git_target_not_found");
      }
      this.projectBinding = { version: view.version + 1, binding: {
        ...input, profileLabel: profile.label, expectedRemoteOid: sampleBranch.oid, lastCommitOid: null,
        sync: "saved", pending: 0, errorCode: null,
      } };
    } else return rejectDemoAction();
    return this.projectBinding;
  }

  smtp(action: string | undefined, request: DemoRequest) {
    if (!action && request.method === "GET") return this.mail;
    matchVersion(request, this.mail);
    if (action === "test" && request.method === "POST") {
      demoInput(smtpTestSchema, request.body);
      return null;
    }
    if (action || request.method !== "PUT") return rejectDemoAction();
    const draft = demoInput(smtpSaveSchema, request.body);
    const version = this.mail.version + 1;
    if (draft.enabled) {
      const { host, port, login, from, tlsPolicy } = draft.settings;
      this.mail = { enabled: true, version, settings: { host, port, login, from, tlsPolicy }, hasSecret: false, verification: "unverified" };
    } else this.mail = { ...this.mail, version, enabled: false };
    return this.mail;
  }
}
