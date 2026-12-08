import { browserUuid } from '../../shared/browser-uuid.js';
import { z } from "zod";
import {
  accountNameSchema, inviteCreateInputSchema, personRoleInputSchema, roleFields,
  type ExternalRole, type Invitation, type Person, type ProfileDetails, type ProjectMember,
} from "../../contracts/external-account.js";
import { roleIdSchema, standardProjectRoles } from "../../contracts/external-access.js";
import type { Language } from "../../ui/workbenchI18n.js";
import { manifest, sandboxProjectKey, workingCopyId } from "../project.js";
import { daysFromNow, demoInput, demoPage, matchVersion, rejectDemoAction, type DemoRequest } from "./request.js";

type PersonRecord = Omit<Person, "projectCount" | "name"> & { name: string | Record<Language, string> };
type Membership = Pick<ProjectMember, "joinedRole" | "overrideRole" | "version">;
const createdAt = "2026-01-15T12:00:00.000Z";
const demoProject = { projectKey: sandboxProjectKey, workingCopyId, name: manifest.name };
const roleCreate = z.strictObject({ ...roleFields, roleId: roleIdSchema });
const roleEdit = z.strictObject(roleFields);
const editName = z.strictObject({ name: accountNameSchema });
const setRole = z.strictObject({ overrideRole: roleIdSchema.nullable() });

const adminRecord: PersonRecord = {
  id: "20000000-0000-4000-8000-000000000001", name: "Helpra", email: "example@helpra.app",
  globalRole: "Admin", defaultRole: null, version: 1,
};
const samplePeople = [
  { id: "20000000-0000-4000-8000-000000000002", name: { en: "Design team", ru: "Команда дизайна" },
    email: "designer@helpra.app", defaultRole: "designer" },
  { id: "20000000-0000-4000-8000-000000000003", name: { en: "Development team", ru: "Команда разработки" },
    email: "developer@helpra.app", defaultRole: "developer" },
  { id: "20000000-0000-4000-8000-000000000004", name: { en: "Client team", ru: "Команда клиента" },
    email: "client@helpra.app", defaultRole: "client" },
];
const seededRoles: readonly ExternalRole[] = [
  ...Object.entries(standardProjectRoles).map(([roleId, role]) => ({
    roleId, ...role, createdAt, updatedAt: createdAt, isSystem: true, version: 1, memberCount: 0,
  })),
  { roleId: "reviewer", name: "Reviewer", permissions: [...standardProjectRoles.client.permissions],
    isSystem: false, version: 1, memberCount: 0, createdAt, updatedAt: createdAt },
];

function invitationLink(invite: Invitation) {
  return { invitation: invite, url: `https://example.com/invite#demo-${invite.id}-${invite.linkVersion}` };
}

function assignedRole(membership: Membership): string {
  return membership.overrideRole ?? membership.joinedRole;
}

function localizedPerson({ name, ...person }: PersonRecord, language: Language): Omit<Person, "projectCount"> {
  return { ...person, name: typeof name === "string" ? name : name[language] };
}

export class DemoDirectory {
  private readonly staff = new Map<string, PersonRecord>([
    [adminRecord.id, adminRecord],
    ...samplePeople.map((person): [string, PersonRecord] => [person.id, { ...person, globalRole: "Member", version: 1 }]),
  ]);
  private readonly memberships = new Map<string, Membership>(samplePeople.slice(0, 2)
    .map(person => [person.id, { joinedRole: person.defaultRole, overrideRole: null, version: 1 }]));
  private readonly roleList = new Map(seededRoles.map(role => [role.roleId, role]));
  private invites: Invitation[] = [{
    id: "30000000-0000-4000-8000-000000000001", email: "guest@helpra.app", globalRole: "Member", defaultRole: "client",
    version: 1, linkVersion: 1, expiresAt: daysFromNow(7), delivery: "unavailable",
  }];

  get memberCount(): number { return this.memberships.size; }

  get profile(): ProfileDetails {
    return { ...localizedPerson(this.person(adminRecord.id), "en"), createdAt, mailEnabled: false };
  }

  editProfile(request: DemoRequest): ProfileDetails {
    if (request.method !== "PATCH") return rejectDemoAction();
    const profile = this.person(adminRecord.id);
    matchVersion(request, profile);
    const { name } = demoInput(editName, request.body);
    this.staff.set(profile.id, { ...profile, name, version: profile.version + 1 });
    return this.profile;
  }

  private person(id: string): PersonRecord {
    return this.staff.get(id) ?? rejectDemoAction("missing_reference");
  }

  private role(id: string): ExternalRole {
    return this.roleList.get(id) ?? rejectDemoAction("missing_reference");
  }

  private rolesView() {
    const people = [...this.staff.values()];
    const roles = [...this.roleList.values()].map(role => ({
      ...role,
      memberCount: people.filter(person => {
        const member = this.memberships.get(person.id);
        return person.defaultRole === role.roleId || (member && assignedRole(member) === role.roleId);
      }).length,
    }));
    return { roles, adminCount: people.filter(person => person.globalRole === "Admin").length };
  }

  roles(id: string | undefined, request: DemoRequest) {
    if (!id && request.method === "GET") return this.rolesView();
    if (!id && request.method === "POST") {
      const draft = demoInput(roleCreate, request.body);
      const now = new Date().toISOString();
      if (this.roleList.has(draft.roleId) || draft.roleId === "admin") return rejectDemoAction("account_conflict");
      this.roleList.set(draft.roleId, { ...draft, createdAt: now, updatedAt: now, isSystem: false, version: 1, memberCount: 0 });
      return this.rolesView();
    }
    if (!id) return rejectDemoAction();
    const role = this.role(id);
    matchVersion(request, role);
    if (request.method === "PATCH") {
      const draft = demoInput(roleEdit, request.body);
      const fields = role.isSystem ? { permissions: draft.permissions } : draft;
      this.roleList.set(id, { ...role, ...fields, updatedAt: new Date().toISOString(), version: role.version + 1 });
    } else if (request.method === "DELETE") {
      const used = [...this.staff.values()].some(person => person.defaultRole === id) ||
        [...this.memberships.values()].some(member => member.joinedRole === id || member.overrideRole === id) ||
        this.invites.some(invite => invite.defaultRole === id);
      if (role.isSystem || used) return rejectDemoAction("role_conflict");
      this.roleList.delete(id);
    } else return rejectDemoAction();
    return this.rolesView();
  }

  people(id: string | undefined, section: string | undefined, request: DemoRequest) {
    if (!id && request.method === "GET") {
      return demoPage([...this.staff.values()].map(person => ({
        ...localizedPerson(person, request.language), projectCount: person.globalRole === "Admin" || this.memberships.has(person.id) ? 1 : 0,
      })), request.query);
    }
    if (!id) return rejectDemoAction();
    const person = this.person(id);
    if (section === "projects" && request.method === "GET") {
      const member = this.memberships.get(id);
      const projects = person.globalRole === "Admin" || member
        ? [{ ...demoProject, roleId: member ? assignedRole(member) : null }] : [];
      return demoPage(projects, request.query);
    }
    if (section || id === adminRecord.id) return rejectDemoAction();
    matchVersion(request, person);
    if (request.method === "DELETE") {
      this.staff.delete(id);
      this.memberships.delete(id);
    } else if (request.method === "PATCH") {
      const draft = demoInput(personRoleInputSchema, request.body);
      if (draft.globalRole === "Admin") this.memberships.delete(id);
      else {
        this.role(draft.defaultRole);
        if (person.globalRole === "Admin" && draft.projectKeys?.includes(sandboxProjectKey)) {
          this.memberships.set(id, { joinedRole: draft.defaultRole, overrideRole: null, version: 1 });
        }
      }
      this.staff.set(id, { ...person, globalRole: draft.globalRole, defaultRole: draft.defaultRole, version: person.version + 1 });
    } else return rejectDemoAction();
    return null;
  }

  projects(request: DemoRequest) {
    if (request.method !== "GET") return rejectDemoAction();
    return demoPage([{ ...demoProject, memberCount: this.memberCount }], request.query);
  }

  candidates(request: DemoRequest) {
    if (request.method !== "GET") return rejectDemoAction();
    const query = (request.query.get("q") ?? "").trim().toLowerCase();
    const matches = [...this.staff.values()].map(person => localizedPerson(person, request.language))
      .filter(person => person.globalRole === "Member" && !this.memberships.has(person.id) &&
        `${person.name} ${person.email}`.toLowerCase().includes(query));
    return demoPage(matches.map(({ id, name, email, defaultRole }) => ({ id, name, email, defaultRole })), request.query);
  }

  members(id: string | undefined, request: DemoRequest) {
    if (!id && request.method === "GET") {
      return demoPage([...this.memberships.entries()].map(([key, membership]) => {
        const { id, name, email } = localizedPerson(this.person(key), request.language);
        return { id, name, email, ...membership };
      }), request.query);
    }
    if (!id) return rejectDemoAction();
    const member = this.memberships.get(id);
    if (member) matchVersion(request, member);
    if (request.method === "DELETE" && member) {
      this.memberships.delete(id);
      return { version: null, memberCount: this.memberCount };
    }
    if (request.method !== "PUT") return rejectDemoAction();
    const { overrideRole } = demoInput(setRole, request.body);
    if (overrideRole) this.role(overrideRole);
    const joinedRole = member?.joinedRole ?? this.person(id).defaultRole;
    if (!joinedRole || (!member && request.headers?.["If-None-Match"] !== "*")) return rejectDemoAction("account_conflict");
    const version = (member?.version ?? 0) + 1;
    this.memberships.set(id, { joinedRole, overrideRole, version });
    return { version, memberCount: this.memberCount };
  }

  invitations(id: string | undefined, action: string | undefined, request: DemoRequest) {
    if (!id && request.method === "GET") return { ...demoPage(this.invites, request.query), total: this.invites.length };
    if (!id && request.method === "POST") {
      const draft = demoInput(inviteCreateInputSchema, request.body);
      if (draft.email) demoInput(z.email(), draft.email);
      if (draft.defaultRole) this.role(draft.defaultRole);
      const next: Invitation = { ...draft, id: browserUuid(), delivery: draft.email ? "unavailable" : "link",
        expiresAt: daysFromNow(7), version: 1, linkVersion: 1 };
      this.invites = [next, ...this.invites];
      return invitationLink(next);
    }
    const invite = this.invites.find(item => item.id === id) ?? rejectDemoAction("missing_reference");
    matchVersion(request, invite);
    if (!action && request.method === "DELETE") {
      this.invites = this.invites.filter(item => item !== invite);
      return null;
    }
    if (action === "rotate" && request.method === "POST") {
      const replacement = { ...invite, version: invite.version + 1, linkVersion: invite.linkVersion + 1, expiresAt: daysFromNow(7) };
      this.invites = this.invites.map(item => item === invite ? replacement : item);
      return invitationLink(replacement);
    }
    return rejectDemoAction();
  }
}
