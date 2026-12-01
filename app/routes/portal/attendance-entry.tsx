import { useEffect, useMemo, useState } from "react";
import {
  Form,
  useActionData,
  useFetcher,
  useLoaderData,
  useNavigate,
  useNavigation,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import type { MetaFunction } from "react-router";
import { requireUser } from "~/lib/auth.server";
import { db } from "~/lib/db.server";
import { createAttendeeProfile, resetAttendeeStarterPassword } from "~/lib/attendee-account.server";
import { recordAdminAuditEvent } from "~/lib/admin-audit.server";
import { updateAttendanceRecords, type AttendanceStatus, type AttendanceType } from "~/lib/attendance.server";
import { calendarDateToUtc, getChurchCalendarDate, isCalendarDate } from "~/lib/calendar-date";
import { PortalHeader, PortalPage, PortalSection, portalButtonClasses } from "~/components/ui/Portal";

export const meta: MetaFunction = () => [{ title: "Attendance & Check-in — Powerhouse Church Portal" }];

const CATEGORIES = ["ADULT", "YOUNG_PROFESSIONAL", "KIDS"] as const;
const categoryName: Record<string, string> = {
  ADULT: "Adult",
  YOUNG_PROFESSIONAL: "Young Professional",
  KIDS: "Kids",
};
const isEntryRole = (role: string) => role === "ADMIN" || role === "USHER";
type AttendanceEntryProfile = {
  id: string;
  firstName: string;
  lastName: string;
  category: string | null;
  cellGroupId: string | null;
  guardianProfileId: string | null;
  linkedUser: { username: string | null; role: string } | null;
  cellGroup: { id: string; name: string; leaderId: string } | null;
};

export async function loader({ request }: LoaderFunctionArgs) {
  const { user } = await requireUser(request);
  if (!isEntryRole(user.role)) throw new Response("Forbidden", { status: 403 });
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 80);
  const selectedId = url.searchParams.get("selected") ?? "";
  const lookupOnly = url.searchParams.get("lookup") === "1";
  const requestedStatus = url.searchParams.get("status");
  const statusFilter = ["ALL", "PRESENT", "ABSENT", "UNMARKED"].includes(requestedStatus ?? "")
    ? requestedStatus!
    : "UNMARKED";
  const categoryFilter = CATEGORIES.includes(url.searchParams.get("category") as (typeof CATEGORIES)[number])
    ? url.searchParams.get("category")!
    : "";
  const cellGroupFilter = url.searchParams.get("cellGroupId") ?? "";
  const today = getChurchCalendarDate();
  const requestedDate = url.searchParams.get("date") ?? "";
  const date = isCalendarDate(requestedDate) && requestedDate <= today ? requestedDate : today;
  const requestedType = url.searchParams.get("type");
  const type: AttendanceType = requestedType === "CELL_GROUP" ? "CELL_GROUP" : "SUNDAY_SERVICE";
  const terms = q.split(/\s+/).filter(Boolean).slice(0, 4);
  const attendeeWhere = {
    isActive: true,
    ...(terms.length ? {
      AND: terms.map((term) => ({ OR: [
        { firstName: { contains: term, mode: "insensitive" as const } },
        { lastName: { contains: term, mode: "insensitive" as const } },
      ] })),
    } : { id: "__no_search__" }),
  };
  const [matches, selected, groups, guardians, roster] = await Promise.all([
    terms.length ? db.attendeeProfile.findMany({
      where: attendeeWhere,
      take: 10,
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      select: { id: true, firstName: true, lastName: true, category: true, cellGroupId: true, guardianProfileId: true,
        linkedUser: { select: { username: true, role: true } },
        cellGroup: { select: { id: true, name: true, leaderId: true } } },
    }) : Promise.resolve([]),
    selectedId ? db.attendeeProfile.findFirst({
      where: { id: selectedId, isActive: true },
      select: { id: true, firstName: true, lastName: true, category: true, cellGroupId: true,
        guardianProfileId: true,
        cellGroup: { select: { id: true, name: true, leaderId: true } },
        linkedUser: { select: { username: true, role: true } } },
    }) : Promise.resolve(null),
    db.cellGroup.findMany({
      where: { isActive: true },
      orderBy: { name: "asc" },
      select: { id: true, name: true, leaderId: true },
    }),
    db.attendeeProfile.findMany({
      where: { isActive: true, category: { in: ["ADULT", "YOUNG_PROFESSIONAL"] } },
      take: 500,
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      select: { id: true, firstName: true, lastName: true },
    }),
    !lookupOnly ? db.attendeeProfile.findMany({
      where: { isActive: true },
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      select: {
        id: true,
        firstName: true,
        lastName: true,
        category: true,
        cellGroupId: true,
        guardianProfileId: true,
        linkedUser: { select: { username: true, role: true } },
        cellGroup: { select: { id: true, name: true, leaderId: true } },
      },
    }) : Promise.resolve([]),
  ]);
  const attendanceDate = calendarDateToUtc(date);
  const attendanceProfileIds = [...new Set([
    ...roster.map((profile) => profile.id),
    ...matches.map((profile) => profile.id),
    ...(selected ? [selected.id] : []),
  ])];
  const attendanceRecords = attendanceProfileIds.length ? await db.attendance.findMany({
    where: { attendeeProfileId: { in: attendanceProfileIds }, type, date: attendanceDate },
    select: {
      attendeeProfileId: true, status: true, categorySnapshot: true,
      cellGroupNameSnapshot: true, cellLeaderNameSnapshot: true,
    },
  }) : [];
  const attendanceMap = new Map(attendanceRecords.map((record) => [record.attendeeProfileId, record]));
  const leaderIds = [...new Set([...groups.map((g) => g.leaderId), ...(selected?.cellGroup?.leaderId ? [selected.cellGroup.leaderId] : []), ...matches.map((m) => m.cellGroup?.leaderId).filter((id): id is string => Boolean(id)), ...roster.map((profile) => profile.cellGroup?.leaderId).filter((id): id is string => Boolean(id))])];
  const leaders = leaderIds.length ? await db.user.findMany({ where: { id: { in: leaderIds } }, select: { id: true, firstName: true, lastName: true } }) : [];
  const leaderNames = new Map(leaders.map((leader) => [leader.id, `${leader.firstName} ${leader.lastName}`.trim()]));
  const withDetails = (profile: AttendanceEntryProfile) => {
    const record = attendanceMap.get(profile.id);
    const currentCellGroupName = profile.cellGroup?.name ?? "Unassigned";
    const currentCellLeaderName = profile.cellGroup?.leaderId
      ? leaderNames.get(profile.cellGroup.leaderId) ?? "Unassigned"
      : "Unassigned";
    return {
      ...profile,
      status: record?.status ?? null,
      categoryAtTime: record ? record.categorySnapshot ?? "Unclassified" : profile.category ?? "Unclassified",
      cellGroupAtTime: record ? record.cellGroupNameSnapshot ?? "Historical assignment unavailable" : currentCellGroupName,
      cellLeaderAtTime: record ? record.cellLeaderNameSnapshot ?? "Historical assignment unavailable" : currentCellLeaderName,
      currentCellGroupName,
      currentCellLeaderName,
    };
  };
  return {
    q,
    isAdmin: user.role === "ADMIN",
    matches: matches.map(withDetails),
    selected: selected ? withDetails(selected) : null,
    groups: groups.map((group) => ({ ...group, leaderName: leaderNames.get(group.leaderId) ?? "Cell leader" })),
    guardians,
    date,
    type,
    roster: roster.map(withDetails),
    attendanceMap: Object.fromEntries(attendanceRecords.map((record) => [record.attendeeProfileId, record.status])),
    statusFilter,
    categoryFilter,
    cellGroupFilter,
    today,
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const { user } = await requireUser(request);
  if (!isEntryRole(user.role)) throw new Response("Forbidden", { status: 403 });
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");

  if (intent === "create") {
    const firstName = String(form.get("firstName") ?? "").trim();
    const lastName = String(form.get("lastName") ?? "").trim();
    const category = String(form.get("category") ?? "");
    const email = String(form.get("email") ?? "").trim();
    const cellGroupId = String(form.get("cellGroupId") ?? "") || null;
    const guardianProfileId = String(form.get("guardianProfileId") ?? "") || null;
    if (!firstName || !lastName || firstName.length > 50 || lastName.length > 50 || !CATEGORIES.includes(category as (typeof CATEGORIES)[number])) return { error: "Enter a first name, last name, and attendee category." };
    if (email && !/^\S+@\S+\.\S+$/.test(email)) return { error: "Enter a valid email address or leave it blank." };
    if (category === "KIDS" && email) return { error: "Kids are roster-only and do not receive portal logins. Leave the email blank." };
    if (category !== "KIDS" && guardianProfileId) return { error: "Only a child attendee can be linked to a guardian." };
    if (cellGroupId && !(await db.cellGroup.findFirst({ where: { id: cellGroupId, isActive: true }, select: { id: true } }))) return { error: "Choose an active cell group." };
    if (guardianProfileId && !(await db.attendeeProfile.findFirst({ where: { id: guardianProfileId, isActive: true, category: { in: ["ADULT", "YOUNG_PROFESSIONAL"] } }, select: { id: true } }))) return { error: "Choose an active Adult or Young Professional guardian." };
    const duplicate = await db.attendeeProfile.findFirst({
      where: { isActive: true, firstName: { equals: firstName, mode: "insensitive" }, lastName: { equals: lastName, mode: "insensitive" } },
      select: { id: true },
    });
    if (duplicate) return { error: "An attendee with this name is already on the roster. Search and select the existing profile to avoid a duplicate." };
    try {
      const created = await createAttendeeProfile({
        firstName, lastName, category: category as (typeof CATEGORIES)[number], cellGroupId, guardianProfileId, email: email || null,
      });
      const group = cellGroupId ? await db.cellGroup.findUnique({ where: { id: cellGroupId }, select: { name: true, leaderId: true } }) : null;
      const leader = group ? await db.user.findUnique({ where: { id: group.leaderId }, select: { firstName: true, lastName: true } }) : null;
      await recordAdminAuditEvent({ request, actorId: user.id, actorRole: user.role, action: "attendee.create", entityType: "attendeeProfile", entityId: created.attendee.id, summary: `Created attendee profile for ${firstName} ${lastName}`, details: { category, cellGroupId, linkedLogin: Boolean(created.username) } });
      return {
        created: {
          ...created.attendee,
          cellGroupId,
          guardianProfileId,
          linkedUser: created.username ? { username: created.username, role: "ATTENDEE" } : null,
          cellGroup: group ? { id: cellGroupId!, name: group.name, leaderId: group.leaderId } : null,
          categoryAtTime: categoryName[created.attendee.category ?? ""] ?? "Unclassified",
          cellGroupAtTime: group?.name ?? "Unassigned",
          cellLeaderAtTime: leader ? `${leader.firstName} ${leader.lastName}`.trim() : "Unassigned",
          currentCellGroupName: group?.name ?? "Unassigned",
          currentCellLeaderName: leader ? `${leader.firstName} ${leader.lastName}`.trim() : "Unassigned",
          status: null,
        },
        username: created.username,
        starterPassword: created.starterPassword,
      };
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Could not create this attendee. Please try again." };
    }
  }

  if (intent === "reset-starter-password") {
    if (user.role !== "ADMIN") throw new Response("Forbidden", { status: 403 });
    const attendeeProfileId = String(form.get("attendeeProfileId") ?? "");
    try {
      const credential = await resetAttendeeStarterPassword(attendeeProfileId);
      await recordAdminAuditEvent({
        request,
        actorId: user.id,
        actorRole: user.role,
        action: "attendee.account.reset",
        entityType: "attendeeProfile",
        entityId: credential.attendeeId,
        summary: `Reset portal password for ${credential.firstName} ${credential.lastName}`,
        details: { username: credential.username },
      });
      return { credential };
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Could not reset this attendee account." };
    }
  }

  if (["bulk-mark-present", "bulk-mark-absent", "bulk-clear"].includes(intent)) {
    const attendeeProfileIds = [...new Set(form.getAll("attendeeProfileIds").map(String).filter(Boolean))];
    const date = String(form.get("date") ?? "");
    const type = String(form.get("type") ?? "");
    if (!attendeeProfileIds.length) return { error: "Select at least one attendee." };
    if (!isCalendarDate(date) || date > getChurchCalendarDate()) return { error: "Choose a valid date that is not in the future." };
    if (type !== "SUNDAY_SERVICE" && type !== "CELL_GROUP") return { error: "Choose a valid gathering." };

    const profiles = await db.attendeeProfile.findMany({
      where: { id: { in: attendeeProfileIds }, isActive: true },
      select: { id: true, firstName: true, lastName: true, cellGroupId: true, linkedUserId: true, category: true },
    });
    if (profiles.length !== attendeeProfileIds.length) return { error: "Some selected attendees are unavailable. Refresh the list and try again." };
    const status: AttendanceStatus | null = intent === "bulk-mark-present"
      ? "PRESENT"
      : intent === "bulk-mark-absent"
        ? "ABSENT"
        : null;
    const saved = await updateAttendanceRecords({
      actorId: user.id,
      members: profiles.map(({ id, cellGroupId, linkedUserId, category }) => ({ id, cellGroupId, linkedUserId, category })),
      date,
      type: type as AttendanceType,
      status,
      atomic: true,
    });
    if (status || saved.affectedIds.length > 0) {
      await recordAdminAuditEvent({
        request,
        actorId: user.id,
        actorRole: user.role,
        action: status ? "attendance.mark.bulk" : "attendance.clear.bulk",
        entityType: "attendance",
        entityId: `${type}:${date}:bulk`,
        summary: status
          ? `Marked ${profiles.length} attendees ${status.toLowerCase()} for ${date}`
          : `Cleared attendance for ${saved.affectedIds.length} attendees on ${date}`,
        details: { attendeeProfileIds, attendanceType: type, date, status, previousStatuses: saved.previousStatuses },
      });
    }
    return {
      marked: status
        ? `Marked ${profiles.length} attendee${profiles.length === 1 ? "" : "s"} ${status === "PRESENT" ? "present" : "absent"}.`
        : `Cleared attendance for ${saved.affectedIds.length} attendee${saved.affectedIds.length === 1 ? "" : "s"}.`,
    };
  }

  if (intent === "mark") {
    const attendeeProfileId = String(form.get("attendeeProfileId") ?? "");
    const date = String(form.get("date") ?? "");
    const type = String(form.get("type") ?? "");
    const status = String(form.get("status") ?? "");
    if (!isCalendarDate(date) || date > getChurchCalendarDate()) return { error: "Choose a valid date that is not in the future." };
    if (type !== "SUNDAY_SERVICE" && type !== "CELL_GROUP") return { error: "Choose a valid gathering." };
    if (status !== "PRESENT" && status !== "ABSENT") return { error: "Choose Present or Absent." };
    const profile = await db.attendeeProfile.findFirst({ where: { id: attendeeProfileId, isActive: true }, select: { id: true, firstName: true, lastName: true, category: true, cellGroupId: true, linkedUserId: true } });
    if (!profile) return { error: "This attendee is unavailable. Search and select them again." };
    const saved = await updateAttendanceRecords({ actorId: user.id, members: [{ id: profile.id, cellGroupId: profile.cellGroupId, linkedUserId: profile.linkedUserId, category: profile.category }], date, type: type as AttendanceType, status: status as AttendanceStatus, atomic: false });
    await recordAdminAuditEvent({ request, actorId: user.id, actorRole: user.role, action: "attendance.mark", entityType: "attendance", entityId: `${profile.id}:${type}:${date}`, summary: `Marked ${profile.firstName} ${profile.lastName} ${status.toLowerCase()} for ${date}`, details: { attendeeProfileId, attendanceType: type, date, status, previousStatuses: saved.previousStatuses } });
    return { marked: `${profile.firstName} ${profile.lastName} marked ${status === "PRESENT" ? "present" : "absent"}.`, selectedId: profile.id, status };
  }
  if (intent === "clear") {
    const attendeeProfileId = String(form.get("attendeeProfileId") ?? "");
    const date = String(form.get("date") ?? "");
    const type = String(form.get("type") ?? "");
    if (!isCalendarDate(date) || date > getChurchCalendarDate()) return { error: "Choose a valid date that is not in the future." };
    if (type !== "SUNDAY_SERVICE" && type !== "CELL_GROUP") return { error: "Choose a valid gathering." };
    const profile = await db.attendeeProfile.findFirst({ where: { id: attendeeProfileId, isActive: true }, select: { id: true, firstName: true, lastName: true, category: true, cellGroupId: true, linkedUserId: true } });
    if (!profile) return { error: "This attendee is unavailable. Search and select them again." };
    const saved = await updateAttendanceRecords({ actorId: user.id, members: [{ id: profile.id, cellGroupId: profile.cellGroupId, linkedUserId: profile.linkedUserId, category: profile.category }], date, type: type as AttendanceType, status: null, atomic: false });
    if (saved.affectedIds.length) {
      await recordAdminAuditEvent({ request, actorId: user.id, actorRole: user.role, action: "attendance.clear", entityType: "attendance", entityId: `${profile.id}:${type}:${date}`, summary: `Cleared attendance for ${profile.firstName} ${profile.lastName} on ${date}`, details: { attendeeProfileId, attendanceType: type, date, previousStatuses: saved.previousStatuses } });
    }
    return { marked: `${profile.firstName} ${profile.lastName} returned to unmarked.`, selectedId: profile.id, status: null };
  }
  return { error: "Unknown action." };
}

export default function AttendanceEntryPage() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const searcher = useFetcher<typeof loader>();
  const navigation = useNavigation();
  const navigate = useNavigate();
  const [query, setQuery] = useState(data.q);
  const [selectedId, setSelectedId] = useState(data.selected?.id ?? "");
  const [date, setDate] = useState(data.date);
  const [type, setType] = useState<AttendanceType>(data.type);
  const [rosterQuery, setRosterQuery] = useState("");
  const [selectedRosterIds, setSelectedRosterIds] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState(data.statusFilter);
  const [categoryFilter, setCategoryFilter] = useState(data.categoryFilter);
  const [cellGroupFilter, setCellGroupFilter] = useState(data.cellGroupFilter);
  const [debouncedSearchPending, setDebouncedSearchPending] = useState(false);
  useEffect(() => setQuery(data.q), [data.q]);
  useEffect(() => setSelectedId(data.selected?.id ?? ""), [data.selected?.id]);
  useEffect(() => {
    setDate(data.date);
    setType(data.type);
    setSelectedRosterIds([]);
  }, [data.date, data.type]);
  useEffect(() => {
    if (result && "created" in result && result.created) setSelectedId(result.created.id);
  }, [result]);
  useEffect(() => {
    if (result && "marked" in result) setSelectedRosterIds([]);
  }, [result]);
  useEffect(() => {
    const normalizedQuery = query.trim();
    setDebouncedSearchPending(false);
    if (!normalizedQuery) return;

    const loadingTimer = window.setTimeout(() => setDebouncedSearchPending(true), 150);
    const searchTimer = window.setTimeout(() => {
      const params = new URLSearchParams({ q: normalizedQuery, date, type });
      params.set("lookup", "1");
      searcher.load(`/portal/attendance-entry?${params}`);
    }, 250);
    return () => {
      window.clearTimeout(loadingTimer);
      window.clearTimeout(searchTimer);
    };
  }, [date, query, type]);
  const matches = searcher.data?.q === query.trim()
    ? searcher.data.matches
    : query.trim() === data.q
      ? data.matches
      : [];
  const isCurrentSearchResultReady =
    searcher.state === "idle" && searcher.data?.q === query.trim();
  const isSearchLoading =
    Boolean(query.trim()) &&
    !isCurrentSearchResultReady &&
    (debouncedSearchPending || searcher.state !== "idle");
  const selected = (result && "created" in result ? result.created : null) ?? searcher.data?.selected ?? data.selected;
  const selectedProfile = selected && selected.id === selectedId
    ? selected
    : matches.find((match) => match.id === selectedId) ?? (data.selected?.id === selectedId ? data.selected : null);
  const displayedSelectedStatus = result && "selectedId" in result && result.selectedId === selectedProfile?.id && "status" in result
    ? result.status
    : selectedProfile?.status ?? null;
  const isSubmitting = navigation.state === "submitting";
  const isBusy = navigation.state !== "idle";
  const normalizedRosterQuery = rosterQuery.trim().toLocaleLowerCase();
  const filteredRoster = useMemo(() => data.roster.filter((attendee) => {
    const status = data.attendanceMap[attendee.id];
    if (statusFilter !== "ALL" && (statusFilter === "UNMARKED" ? status : status !== statusFilter)) return false;
    if (categoryFilter && (attendee.categoryAtTime ?? attendee.category ?? "") !== categoryFilter) return false;
    if (cellGroupFilter === "unassigned" && attendee.cellGroupId) return false;
    if (cellGroupFilter && cellGroupFilter !== "unassigned" && attendee.cellGroupId !== cellGroupFilter) return false;
    if (!normalizedRosterQuery) return true;
    const searchable = `${attendee.firstName} ${attendee.lastName} ${attendee.cellGroupAtTime} ${attendee.cellLeaderAtTime} ${categoryName[attendee.categoryAtTime ?? attendee.category ?? ""] ?? ""}`.toLocaleLowerCase();
    return searchable.includes(normalizedRosterQuery);
  }), [categoryFilter, cellGroupFilter, data.attendanceMap, data.roster, normalizedRosterQuery, statusFilter]);
  useEffect(() => {
    const visibleIds = new Set(filteredRoster.map((attendee) => attendee.id));
    setSelectedRosterIds((current) => {
      const next = current.filter((id) => visibleIds.has(id));
      return next.length === current.length ? current : next;
    });
  }, [filteredRoster]);
  const selectedRosterSet = new Set(selectedRosterIds);
  const allVisibleRosterSelected = filteredRoster.length > 0 && filteredRoster.every((attendee) => selectedRosterSet.has(attendee.id));
  const updateAttendanceFilters = (nextDate: string, nextType: AttendanceType) => {
    setDate(nextDate);
    setType(nextType);
    const params = new URLSearchParams({
      date: nextDate,
      type: nextType,
      status: statusFilter,
      ...(categoryFilter ? { category: categoryFilter } : {}),
      ...(cellGroupFilter ? { cellGroupId: cellGroupFilter } : {}),
    });
    navigate(`/portal/attendance-entry?${params}`);
  };
  const toggleVisibleRoster = () => {
    const visibleIds = filteredRoster.map((attendee) => attendee.id);
    setSelectedRosterIds((current) => allVisibleRosterSelected
      ? current.filter((id) => !visibleIds.includes(id))
      : [...new Set([...current, ...visibleIds])]);
  };

  return (
    <PortalPage>
      <PortalHeader eyebrow="Usher & Admin" title="Attendance & Check-in" subtitle="Find an existing attendee or register someone new. Creating a profile never marks attendance; choose Present or Absent after selecting a person." />
      {result && "error" in result && typeof result.error === "string" ? <p role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800">{result.error}</p> : null}
      {result && "notice" in result && typeof result.notice === "string" ? <p role="status" className="mb-4 rounded-xl border border-green-200 bg-green-50 p-3 text-sm text-green-800">{result.notice}</p> : null}
      {result && "marked" in result && typeof result.marked === "string" ? <p role="status" className="mb-4 rounded-xl border border-green-200 bg-green-50 p-3 text-sm text-green-800">{result.marked}</p> : null}
      {result && "created" in result && result.created ? <div role="status" className="mb-4 rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm text-blue-950"><p className="font-semibold">Profile created for {result.created.firstName} {result.created.lastName}.</p>{result.username && result.starterPassword ? <dl className="mt-2 grid gap-1 sm:grid-cols-2"><div><dt className="text-xs font-semibold uppercase tracking-wide text-blue-800">Username</dt><dd className="font-mono">{result.username}</dd></div><div><dt className="text-xs font-semibold uppercase tracking-wide text-blue-800">Starter password</dt><dd className="font-mono">{result.starterPassword}</dd></div></dl> : <p className="mt-1">Kids profiles are roster-only and do not have portal logins.</p>}{result.username ? <p className="mt-2">Share these credentials with the attendee. They must choose a personal password before using the portal.</p> : null}<p className="mt-2">Select Present or Absent below to record attendance.</p></div> : null}
      {result && "credential" in result && result.credential ? <div role="status" className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950"><p className="font-semibold">Starter password reset for {result.credential.firstName} {result.credential.lastName}.</p><dl className="mt-2 grid gap-1 sm:grid-cols-2"><div><dt className="text-xs font-semibold uppercase tracking-wide text-amber-800">Username</dt><dd className="font-mono">{result.credential.username}</dd></div><div><dt className="text-xs font-semibold uppercase tracking-wide text-amber-800">Starter password</dt><dd className="font-mono">{result.credential.starterPassword}</dd></div></dl><p className="mt-2">Share these credentials with the attendee. They must choose a personal password before using the portal.</p></div> : null}
      <PortalSection className="mb-5">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-sm font-semibold text-gray-700">Gathering<select value={type} disabled={isBusy} onChange={(event) => updateAttendanceFilters(date, event.target.value as AttendanceType)} className="min-h-12 rounded-xl border border-gray-300 bg-white px-3 disabled:opacity-60"><option value="SUNDAY_SERVICE">Sunday Service</option><option value="CELL_GROUP">Cell Group</option></select></label>
          <label className="grid gap-1 text-sm font-semibold text-gray-700">Date<input type="date" max={data.today} value={date} disabled={isBusy} onChange={(event) => updateAttendanceFilters(event.target.value, type)} className="min-h-12 rounded-xl border border-gray-300 bg-white px-3 disabled:opacity-60" /></label>
        </div>
        <p className="mt-2 text-sm text-gray-500">The same gathering and date apply to quick check-in and the unmarked list.</p>
      </PortalSection>
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1.3fr)_minmax(19rem,0.7fr)] xl:auto-rows-max">
        <PortalSection className="xl:col-start-1 xl:row-start-1">
          <h2 className="text-lg font-bold text-gray-900">Find an attendee</h2>
          <label htmlFor="attendee-search" className="mt-3 block text-sm font-semibold text-gray-700">Search by first or last name</label>
          <div className="relative mt-1">
            <input id="attendee-search" autoComplete="off" value={query} onKeyDown={(event) => { if (event.key === "Escape") { setSelectedId(""); setQuery(""); } }} onChange={(event) => { setSelectedId(""); setQuery(event.target.value); }} placeholder="Start typing a name…" aria-controls="attendee-search-results" className="min-h-12 w-full rounded-xl border border-gray-300 px-4 pr-12 text-base shadow-sm outline-none focus:border-red-700 focus:ring-2 focus:ring-red-100" />
            {isSearchLoading ? <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-4 flex items-center"><span className="h-5 w-5 animate-spin rounded-full border-2 border-gray-300 border-t-red-700" /></span> : null}
          </div>
          {query.trim() ? <div id="attendee-search-results" className="mt-2 overflow-hidden rounded-xl border border-gray-200" role="region" aria-label="Matching attendees" aria-busy={isSearchLoading}>
            {isSearchLoading ? <>
              <p role="status" aria-live="polite" className="sr-only">Searching attendees…</p>
              <div aria-hidden="true" className="space-y-1 bg-white p-3">
                {[0, 1, 2].map((row) => <div key={row} className="flex min-h-12 animate-pulse flex-col justify-center gap-2 border-b border-gray-100 px-1 last:border-0"><span className="h-3 w-2/5 rounded bg-gray-200" /><span className="h-2.5 w-3/5 rounded bg-gray-100" /></div>)}
              </div>
            </> : matches.length ? matches.map((match) => <button key={match.id} type="button" aria-pressed={selectedId === match.id} onClick={() => { setSelectedId(match.id); const params = new URLSearchParams({ q: query.trim(), selected: match.id, date, type, lookup: "1" }); searcher.load(`/portal/attendance-entry?${params}`); }} className={`flex min-h-14 w-full flex-col items-start gap-0.5 border-b border-gray-100 px-4 py-2 text-left last:border-b-0 hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-red-700 ${selectedId === match.id ? "bg-red-50" : "bg-white"}`}><span className="font-semibold text-gray-900">{match.firstName} {match.lastName}</span><span className="text-xs text-gray-600">{categoryName[match.categoryAtTime] ?? match.categoryAtTime} · {match.cellGroupAtTime} · {match.cellLeaderAtTime} · {match.status ?? "Unmarked"}</span></button>) : <div className="bg-white px-4 py-3"><p role="status" className="text-sm text-gray-600">No active match for “{query.trim()}”.</p><a href="#quick-registration" className="mt-2 inline-flex min-h-10 items-center font-semibold text-red-700 underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-700">Add a new attendee</a></div>}
          </div> : <p className="mt-2 text-sm text-gray-500">Suggestions show category, cell group, leader, and attendance status. Select a person to confirm before marking.</p>}
        </PortalSection>

        {selectedProfile ? <PortalSection className="border-red-100 bg-red-50/40 xl:col-start-1 xl:row-start-2">
          <div className="flex flex-wrap items-start justify-between gap-2"><div><p className="text-xs font-bold uppercase tracking-wider text-red-700">Selected attendee</p><h2 className="mt-1 text-xl font-bold text-gray-900">{selectedProfile.firstName} {selectedProfile.lastName}</h2><p className="mt-1 text-sm text-gray-700">{categoryName[selectedProfile.categoryAtTime] ?? selectedProfile.categoryAtTime} · {selectedProfile.cellGroupAtTime} · {selectedProfile.cellLeaderAtTime}</p><p className="mt-1 text-sm font-semibold text-gray-700">Current status: {displayedSelectedStatus ?? "Unmarked"}</p></div><button type="button" onClick={() => { setSelectedId(""); setQuery(""); }} className="min-h-10 rounded-lg px-3 text-sm font-semibold text-gray-600 hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-700">Change</button></div>
          {"linkedUser" in selectedProfile && selectedProfile.linkedUser?.role === "ATTENDEE" ? <div className="mt-4 rounded-xl border border-gray-200 bg-white p-3"><p className="text-sm text-gray-700">Portal username: <span className="font-mono font-semibold">{selectedProfile.linkedUser.username ?? "Unavailable"}</span></p>{data.isAdmin ? <Form method="post" className="mt-3"><input type="hidden" name="intent" value="reset-starter-password" /><input type="hidden" name="attendeeProfileId" value={selectedProfile.id} /><button className={portalButtonClasses({ variant: "secondary", className: "min-h-10" })}>Reset to starter password</button><p className="mt-1 text-xs text-gray-500">The attendee will need to choose a new personal password at next sign-in.</p></Form> : null}</div> : null}
          <Form method="post" className="mt-4 grid grid-cols-2 gap-3"><input type="hidden" name="intent" value="mark" /><input type="hidden" name="attendeeProfileId" value={selectedProfile.id} /><input type="hidden" name="date" value={date} /><input type="hidden" name="type" value={type} /><button name="status" value="PRESENT" disabled={isSubmitting} className="min-h-14 rounded-xl bg-green-700 px-4 text-base font-bold text-white shadow-sm hover:bg-green-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-green-700 focus-visible:ring-offset-2 disabled:opacity-60">✓ Present</button><button name="status" value="ABSENT" disabled={isSubmitting} className="min-h-14 rounded-xl border border-gray-300 bg-white px-4 text-base font-bold text-gray-800 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-700 focus-visible:ring-offset-2 disabled:opacity-60">Absent</button></Form>
          {displayedSelectedStatus ? <Form method="post" className="mt-2"><input type="hidden" name="intent" value="clear" /><input type="hidden" name="attendeeProfileId" value={selectedProfile.id} /><input type="hidden" name="date" value={date} /><input type="hidden" name="type" value={type} /><button disabled={isSubmitting} className="min-h-10 rounded-lg px-3 text-sm font-semibold text-gray-600 hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-700">Return to unmarked</button></Form> : null}
        </PortalSection> : null}

        <PortalSection id="quick-registration" className="xl:col-start-2 xl:row-start-1 xl:row-span-2">
          <h2 className="text-lg font-bold text-gray-900">Quick registration</h2><p className="mb-4 mt-1 text-sm leading-5 text-gray-600">Adults and Young Professionals receive a portal username and shared starter password. Email is optional and can be used as a login identifier. Kids are added to the roster without a portal login.</p>
          <Form method="post" className="grid gap-3"><input type="hidden" name="intent" value="create" />
            <label className="grid gap-1 text-sm font-semibold text-gray-700">First name<input name="firstName" required maxLength={50} autoComplete="given-name" className="min-h-12 rounded-xl border border-gray-300 px-3 font-normal" /></label>
            <label className="grid gap-1 text-sm font-semibold text-gray-700">Last name<input name="lastName" required maxLength={50} autoComplete="family-name" className="min-h-12 rounded-xl border border-gray-300 px-3 font-normal" /></label>
            <label className="grid gap-1 text-sm font-semibold text-gray-700">Category<select name="category" required defaultValue="" className="min-h-12 rounded-xl border border-gray-300 bg-white px-3 font-normal"><option value="" disabled>Select category</option><option value="ADULT">Adult</option><option value="YOUNG_PROFESSIONAL">Young Professional</option><option value="KIDS">Kids</option></select></label>
            <label className="grid gap-1 text-sm font-semibold text-gray-700">Cell leader / group <select name="cellGroupId" defaultValue="" className="min-h-12 rounded-xl border border-gray-300 bg-white px-3 font-normal"><option value="">Unassigned</option>{data.groups.map((group) => <option key={group.id} value={group.id}>{group.leaderName} · {group.name}</option>)}</select></label>
            <label className="grid gap-1 text-sm font-semibold text-gray-700">Email <span className="text-xs font-normal text-gray-600">Optional contact and login identifier for Adults and Young Professionals.</span><input name="email" type="email" autoComplete="email" className="min-h-12 rounded-xl border border-gray-300 px-3 font-normal" /></label>
            <label className="grid gap-1 text-sm font-semibold text-gray-700">Guardian <span className="text-xs font-normal text-gray-600">Optional, for a child’s roster record.</span><select name="guardianProfileId" defaultValue="" className="min-h-12 rounded-xl border border-gray-300 bg-white px-3 font-normal"><option value="">No guardian</option>{data.guardians.map((guardian) => <option key={guardian.id} value={guardian.id}>{guardian.firstName} {guardian.lastName}</option>)}</select></label>
            <button disabled={isSubmitting} className={portalButtonClasses({ className: "mt-1 min-h-12" })}>{isSubmitting ? "Saving…" : "Create attendee profile"}</button>
          </Form>
        </PortalSection>

        <PortalSection className={`xl:col-start-1 ${selectedProfile ? "xl:row-start-3" : "xl:row-start-2"}`}>
          <div className="flex flex-col gap-3">
            <div><h2 className="text-lg font-bold text-gray-900">Attendance roster</h2><p className="mt-1 text-sm text-gray-600">{filteredRoster.length} attendee{filteredRoster.length === 1 ? "" : "s"} shown for {type === "SUNDAY_SERVICE" ? "Sunday Service" : "Cell Group"} on {date}.</p></div>
            <label className="grid gap-1 text-sm font-semibold text-gray-700">Search roster<input value={rosterQuery} onChange={(event) => setRosterQuery(event.target.value)} placeholder="Name, category, group, or leader" className="min-h-11 rounded-xl border border-gray-300 px-3 font-normal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-700" /></label>
            <div className="grid gap-2 sm:grid-cols-3">
              <label className="grid gap-1 text-sm font-semibold text-gray-700">Status<select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} className="min-h-11 rounded-xl border border-gray-300 bg-white px-3"><option value="UNMARKED">Unmarked</option><option value="ALL">All statuses</option><option value="PRESENT">Present</option><option value="ABSENT">Absent</option></select></label>
              <label className="grid gap-1 text-sm font-semibold text-gray-700">Category<select value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)} className="min-h-11 rounded-xl border border-gray-300 bg-white px-3"><option value="">All categories</option>{CATEGORIES.map((category) => <option key={category} value={category}>{categoryName[category]}</option>)}</select></label>
              <label className="grid gap-1 text-sm font-semibold text-gray-700">Cell group<select value={cellGroupFilter} onChange={(event) => setCellGroupFilter(event.target.value)} className="min-h-11 rounded-xl border border-gray-300 bg-white px-3"><option value="">All groups</option><option value="unassigned">Unassigned</option>{data.groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}</select></label>
            </div>
          </div>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-y border-gray-100 py-3">
            <label className="inline-flex min-h-10 items-center gap-2 text-sm font-semibold text-gray-700"><input type="checkbox" checked={allVisibleRosterSelected} onChange={toggleVisibleRoster} disabled={!filteredRoster.length || isBusy} className="h-4 w-4 rounded border-gray-300 text-red-700 focus:ring-2 focus:ring-red-700" />Select all visible ({filteredRoster.length})</label>
            <span className="text-sm text-gray-600" aria-live="polite">{selectedRosterIds.length} selected</span>
          </div>
          <Form method="post" className="mt-2">
            <input type="hidden" name="date" value={date} />
            <input type="hidden" name="type" value={type} />
            <div className="max-h-[32rem] divide-y divide-gray-100 overflow-y-auto">
              {filteredRoster.length ? filteredRoster.map((attendee) => <label key={attendee.id} className="flex min-h-16 cursor-pointer items-center gap-3 px-1 py-2 hover:bg-gray-50 focus-within:bg-red-50">
                <input type="checkbox" name="attendeeProfileIds" value={attendee.id} checked={selectedRosterSet.has(attendee.id)} onChange={() => setSelectedRosterIds((current) => current.includes(attendee.id) ? current.filter((id) => id !== attendee.id) : [...current, attendee.id])} disabled={isBusy} className="h-4 w-4 shrink-0 rounded border-gray-300 text-red-700 focus:ring-2 focus:ring-red-700" />
                <span className="min-w-0 flex-1"><span className="block truncate font-semibold text-gray-900">{attendee.firstName} {attendee.lastName}</span><span className="block truncate text-xs text-gray-600">{categoryName[attendee.categoryAtTime] ?? attendee.categoryAtTime} · {attendee.cellGroupAtTime} · {attendee.cellLeaderAtTime}</span></span>
                <span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-bold ${attendee.status === "PRESENT" ? "bg-green-100 text-green-800" : attendee.status === "ABSENT" ? "bg-red-100 text-red-800" : "bg-gray-100 text-gray-700"}`}>{attendee.status ?? "Unmarked"}</span>
              </label>) : <p role="status" className="py-8 text-center text-sm text-gray-600">{!data.roster.length ? "No active attendees are on the roster yet." : statusFilter === "UNMARKED" && !normalizedRosterQuery && !categoryFilter && !cellGroupFilter ? "Everyone has been marked for this gathering and date." : "No attendees match these filters."}</p>}
            </div>
            <div className="mt-4 grid gap-2 sm:grid-cols-3">
              <button type="submit" name="intent" value="bulk-mark-present" disabled={!selectedRosterIds.length || isBusy || date > data.today} className="min-h-12 rounded-xl bg-green-700 px-3 text-sm font-bold text-white hover:bg-green-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-green-700 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50">Mark present</button>
              <button type="submit" name="intent" value="bulk-mark-absent" disabled={!selectedRosterIds.length || isBusy || date > data.today} className="min-h-12 rounded-xl border border-gray-300 bg-white px-3 text-sm font-bold text-gray-800 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-700 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50">Mark absent</button>
              <button type="submit" name="intent" value="bulk-clear" disabled={!selectedRosterIds.length || isBusy || date > data.today} onClick={(event) => { if (!window.confirm(`Return ${selectedRosterIds.length} selected attendee${selectedRosterIds.length === 1 ? "" : "s"} to unmarked?`)) event.preventDefault(); }} className="min-h-12 rounded-xl border border-amber-300 bg-white px-3 text-sm font-bold text-amber-900 hover:bg-amber-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-700 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50">Unmark</button>
            </div>
          </Form>
        </PortalSection>
      </div>
    </PortalPage>
  );
}
