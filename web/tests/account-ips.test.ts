import { beforeEach, describe, expect, it, vi } from "vitest";
import { env, resetEnvCache } from "@/lib/env";

const mockReturning = vi.fn();
const mockWhere = vi.fn(() => ({ returning: mockReturning }));
const mockSet = vi.fn(() => ({ where: mockWhere }));
const mockUpdate = vi.fn(() => ({ set: mockSet }));

vi.mock("@/lib/db/client", () => ({
  db: () => ({ update: mockUpdate }),
  schema: {
    boundIps: {
      id: "id",
      userId: "user_id",
      label: "label",
      updatedAt: "updated_at",
    },
  },
}));

import { updateBoundIpLabel } from "@/lib/account";
import { HttpError } from "@/lib/http";

describe("env defaults for IP limits", () => {
  beforeEach(() => {
    delete process.env.MAX_BOUND_IPS;
    delete process.env.EXTRA_IP_SLOTS;
    resetEnvCache();
  });

  it("MAX_BOUND_IPS и EXTRA_IP_SLOTS по умолчанию равны 5", () => {
    const e = env();
    expect(e.MAX_BOUND_IPS).toBe(5);
    expect(e.EXTRA_IP_SLOTS).toBe(5);
  });
});

describe("updateBoundIpLabel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("обрезает метку до 60 символов, триммит пробелы и возвращает обновлённое имя", async () => {
    const longLabel = "  " + "А".repeat(70) + "  ";
    const expected = "А".repeat(60);
    mockReturning.mockResolvedValueOnce([{ id: "ip-1", label: expected }]);

    const result = await updateBoundIpLabel("user-1", "ip-1", longLabel);

    expect(result).toBe(expected);
    expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ label: expected }));
  });

  it("бросает 404, если запись не найдена или принадлежит другому пользователю", async () => {
    mockReturning.mockResolvedValueOnce([]);

    await expect(updateBoundIpLabel("user-1", "foreign-ip", "Дом")).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    } satisfies Partial<HttpError>);
  });
});
