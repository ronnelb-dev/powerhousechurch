import type { Prisma } from "@prisma/client";
import { db } from "./db.server";
import { calendarDateToUtc } from "./calendar-date";

export const ATTENDANCE_TYPES = ["SUNDAY_SERVICE", "CELL_GROUP"] as const;
export const ATTENDANCE_STATUSES = ["PRESENT", "ABSENT"] as const;

export type AttendanceType = (typeof ATTENDANCE_TYPES)[number];
export type AttendanceStatus = (typeof ATTENDANCE_STATUSES)[number];
export type AttendanceActor = {
  id: string;
  role: string;
  cellGroupId: string | null;
};
export type AttendanceMember = {
  id: string;
  cellGroupId: string | null;
  linkedUserId: string | null;
  category: string | null;
};

export function assertAttendanceRole(
  actor: AttendanceActor,
): asserts actor is AttendanceActor & { role: "ADMIN" | "CELL_LEADER" | "USHER" } {
  if (
    actor.role !== "ADMIN" &&
    actor.role !== "CELL_LEADER" &&
    actor.role !== "USHER"
  ) {
    throw new Response("Forbidden", { status: 403 });
  }
}

export async function resolveAttendanceMembers({
  actor,
  userIds,
  adminMembersOnly = false,
}: {
  actor: AttendanceActor;
  userIds: string[];
  adminMembersOnly?: boolean;
}): Promise<AttendanceMember[] | null> {
  assertAttendanceRole(actor);
  if (actor.role === "CELL_LEADER" && !actor.cellGroupId) {
    throw new Response("Forbidden", { status: 403 });
  }

  const scopeFilters: Prisma.AttendeeProfileWhereInput[] = [
    {
      OR: [
        { id: { in: userIds } },
        { linkedUserId: { in: userIds } },
      ],
    },
  ];
  if (actor.role === "ADMIN" && adminMembersOnly) {
    scopeFilters.push({
      OR: [
        { linkedUserId: null },
        { linkedUser: { is: { role: { in: ["MEMBER", "ATTENDEE"] } } } },
      ],
    });
  }
  const members = await db.attendeeProfile.findMany({
    where: {
      isActive: true,
      AND: scopeFilters,
      ...(actor.role === "CELL_LEADER"
        ? { cellGroupId: actor.cellGroupId ?? "__no_group__" }
        : {}),
    },
    select: { id: true, cellGroupId: true, linkedUserId: true, category: true },
  });

  if (members.length !== userIds.length) {
    if (actor.role === "CELL_LEADER") {
      throw new Response("Forbidden", { status: 403 });
    }
    return null;
  }

  return members;
}

export async function updateAttendanceRecords({
  actorId,
  members,
  date,
  type,
  status,
  atomic,
}: {
  actorId: string;
  members: AttendanceMember[];
  date: string;
  type: AttendanceType;
  status: AttendanceStatus | null;
  atomic: boolean;
}) {
  const selectedDate = calendarDateToUtc(date);
  const userIds = members.map((member) => member.id);
  const groupIds = [...new Set(members.map((member) => member.cellGroupId).filter((id): id is string => Boolean(id)))];
  const groups = groupIds.length
    ? await db.cellGroup.findMany({
        where: { id: { in: groupIds } },
        select: { id: true, name: true, leaderId: true },
      })
    : [];
  const leaderIds = [...new Set(groups.map((group) => group.leaderId))];
  const leaders = leaderIds.length
    ? await db.user.findMany({
        where: { id: { in: leaderIds } },
        select: { id: true, firstName: true, lastName: true },
      })
    : [];
  const leaderNames = new Map(leaders.map((leader) => [leader.id, `${leader.firstName} ${leader.lastName}`.trim()]));
  const groupsById = new Map(groups.map((group) => [group.id, {
    name: group.name,
    leaderName: leaderNames.get(group.leaderId) ?? "Unassigned",
  }]));
  const assignmentSnapshot = (member: AttendanceMember) => {
    const group = member.cellGroupId ? groupsById.get(member.cellGroupId) : undefined;
    return {
      cellGroupNameSnapshot: group?.name ?? "Unassigned",
      cellLeaderNameSnapshot: group?.leaderName ?? "Unassigned",
    };
  };
  let previousStatuses: Record<string, string> = {};

  if (atomic) {
    previousStatuses = await db.$transaction(async (transaction) => {
      const existingRecords = await transaction.attendance.findMany({
        where: {
          attendeeProfileId: { in: userIds },
          type,
          date: selectedDate,
        },
        select: { attendeeProfileId: true, status: true },
      });
      const statuses = Object.fromEntries(
        existingRecords.map((record) => [record.attendeeProfileId, record.status]),
      );

      if (status) {
        await Promise.all(
          members.map((member) =>
            transaction.attendance.upsert({
              where: {
                attendeeProfileId_type_date: {
                  attendeeProfileId: member.id,
                  type,
                  date: selectedDate,
                },
              },
              update: {
                status,
                markedById: actorId,
                cellGroupId: member.cellGroupId,
                userId: member.linkedUserId,
                categorySnapshot: member.category,
                ...assignmentSnapshot(member),
              },
              create: {
                attendeeProfileId: member.id,
                userId: member.linkedUserId,
                type,
                status,
                date: selectedDate,
                markedById: actorId,
                cellGroupId: member.cellGroupId,
                categorySnapshot: member.category,
                ...assignmentSnapshot(member),
              },
            }),
          ),
        );
      } else {
        await transaction.attendance.deleteMany({
          where: {
            attendeeProfileId: { in: userIds },
            type,
            date: selectedDate,
          },
        });
      }

      return statuses;
    });
  } else if (members[0]) {
    const existingRecords = await db.attendance.findMany({
      where: {
        attendeeProfileId: { in: userIds },
        type,
        date: selectedDate,
      },
      select: { attendeeProfileId: true, status: true },
    });
    previousStatuses = Object.fromEntries(
      existingRecords.map((record) => [record.attendeeProfileId, record.status]),
    );
    const member = members[0];
    if (status) {
      await db.attendance.upsert({
        where: {
          attendeeProfileId_type_date: {
            attendeeProfileId: member.id,
            type,
            date: selectedDate,
          },
        },
        update: {
          status,
          markedById: actorId,
          cellGroupId: member.cellGroupId,
          userId: member.linkedUserId,
          categorySnapshot: member.category,
          ...assignmentSnapshot(member),
        },
        create: {
          attendeeProfileId: member.id,
          userId: member.linkedUserId,
          type,
          status,
          date: selectedDate,
          markedById: actorId,
          cellGroupId: member.cellGroupId,
          categorySnapshot: member.category,
          ...assignmentSnapshot(member),
        },
      });
    } else {
      await db.attendance.deleteMany({
        where: {
          attendeeProfileId: member.id,
          type,
          date: selectedDate,
        },
      });
    }
  }

  return {
    affectedIds: status
      ? userIds
      : userIds.filter((userId) => previousStatuses[userId] !== undefined),
    previousStatuses,
  };
}
