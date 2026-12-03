import { Types } from "mongoose";
import { z } from "zod";
import { AppError } from "../../lib/errors";
import { sarToHalalas } from "../../lib/money";
import { readSheetRows, workbookBuffer } from "../../lib/pagination";
import { bumpOdometer } from "../vehicles/service";
import { Vehicle } from "../vehicles/model";
import { FuelLog } from "./model";

const ARABIC_INDIC = "٠١٢٣٤٥٦٧٨٩";

function normalizeDigits(value: string): string {
  return value.replace(/[٠-٩]/g, (d) => String(ARABIC_INDIC.indexOf(d))).trim();
}

function normalizePlate(value: string): string {
  return normalizeDigits(value).toUpperCase().replace(/[\s\-_]+/g, "");
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]+/g, "");
}

function parseCsvRows(buffer: Buffer): Record<string, string>[] {
  const text = buffer.toString("utf8").replace(/^\uFEFF/, "");
  const lines: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field.trim());
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) lines.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0)) lines.push(row);
  }
  if (lines.length < 2) return [];
  const headers = lines[0];
  return lines.slice(1).map((cells) => {
    const record: Record<string, string> = {};
    headers.forEach((h, idx) => {
      if (h) record[h] = cells[idx] ?? "";
    });
    return record;
  });
}

function pick(record: Record<string, string>, aliases: string[]): string {
  const normalized = new Map<string, string>();
  for (const [k, v] of Object.entries(record)) {
    normalized.set(normalizeKey(k), v);
  }
  for (const alias of aliases) {
    const hit = normalized.get(normalizeKey(alias));
    if (hit !== undefined && hit.trim() !== "") return hit.trim();
  }
  return "";
}

function parseDateValue(raw: string): string | null {
  const clean = normalizeDigits(raw);
  if (!clean) return null;

  // ISO or YYYY-MM-DD / YYYY/MM/DD
  const ymd = clean.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (ymd) {
    const y = Number(ymd[1]);
    const m = Number(ymd[2]);
    const d = Number(ymd[3]);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d) {
      return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
  }

  // DD/MM/YYYY or DD-MM-YYYY
  const dmy = clean.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
  if (dmy) {
    const d = Number(dmy[1]);
    const m = Number(dmy[2]);
    const y = Number(dmy[3]);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d) {
      return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
  }

  const fallback = new Date(clean);
  if (!Number.isNaN(fallback.getTime())) {
    return fallback.toISOString().slice(0, 10);
  }
  return null;
}

function parseNum(raw: string): number {
  const cleaned = normalizeDigits(raw).replace(/,/g, "").replace(/[^\d.-]/g, "");
  return cleaned ? Number(cleaned) : Number.NaN;
}

export type WaiePreviewRow = {
  rowNumber: number;
  externalRef: string;
  plateNumber: string;
  waieTagId: string;
  vehicleId: string | null;
  vehicleLabel: string;
  date: string;
  liters: number;
  cost: number;
  odometerKm: number;
  station: string;
  fuelGrade: string;
  status: "ready" | "duplicate" | "error";
  reason: string;
};

export async function waieFuelTemplate(): Promise<Buffer> {
  return workbookBuffer(
    ["Transaction ID", "Plate Number", "WAIE Tag ID", "Date", "Liters", "Amount (SAR)", "Odometer (km)", "Station", "Fuel Grade"],
    [
      ["WAIE-2026-0001", "ABC 1234", "TAG-9001", "01/12/2026", "55.5", "121.00", "45200", "Aldrees Riyadh North", "91"],
      ["WAIE-2026-0002", "XYZ 5678", "", "02/12/2026", "72.0", "167.76", "88100", "Aldrees Dammam Highway", "95"],
    ],
  );
}

export async function previewWaieFuelImport(buffer: Buffer, filename = "import.xlsx") {
  const isCsv = filename.toLowerCase().endsWith(".csv");
  let rawRows: Record<string, string>[];
  try {
    rawRows = isCsv ? parseCsvRows(buffer) : await readSheetRows(buffer);
  } catch {
    throw new AppError(400, "INVALID_FILE", "Could not read this file. Upload a valid WAIE .xlsx or .csv export.");
  }

  if (rawRows.length === 0) {
    throw new AppError(400, "EMPTY_IMPORT", "No transaction rows found in this file.");
  }
  if (rawRows.length > 2000) {
    throw new AppError(400, "IMPORT_TOO_LARGE", "Import up to 2,000 fuel rows per file.");
  }

  const vehicles = await Vehicle.find({})
    .select("plateNumber name make modelName odometerKm waieTagId")
    .lean();

  const byPlate = new Map<string, (typeof vehicles)[number]>();
  const byTag = new Map<string, (typeof vehicles)[number]>();
  for (const v of vehicles) {
    byPlate.set(normalizePlate(v.plateNumber), v);
    const tag = (v as { waieTagId?: string }).waieTagId;
    if (tag) byTag.set(normalizePlate(tag), v);
  }

  const candidateRefs: string[] = [];
  const parsedDrafts = rawRows.map((record, index) => {
    const rowNumber = index + 2;
    const rawPlate = pick(record, ["Plate Number", "Plate", "Vehicle Plate", "Plate No", "Vehicle Number", "رقم اللوحة", "اللوحة"]);
    const rawTag = pick(record, ["WAIE Tag ID", "Tag ID", "RFID", "Card Number", "Card No", "رقم البطاقة"]);
    const rawDate = pick(record, ["Date", "Transaction Date", "Timestamp", "Fuel Date", "التاريخ", "تاريخ العملية"]);
    const rawLiters = pick(record, ["Liters", "Quantity", "Qty", "Volume", "الكمية", "اللتر", "لترات"]);
    const rawCost = pick(record, ["Amount (SAR)", "Cost (SAR)", "Amount", "Cost", "Total", "Total Amount", "المبلغ", "الإجمالي"]);
    const rawOdo = pick(record, ["Odometer (km)", "Odometer", "Mileage", "KM", "العداد", "قراءة العداد"]);
    const rawStation = pick(record, ["Station", "Station Name", "Branch", "Location", "المحطة", "اسم المحطة"]) || "Aldrees WAIE";
    const rawGrade = pick(record, ["Fuel Grade", "Fuel Type", "Product", "Grade", "نوع الوقود", "المنتج"]);
    const rawRef = pick(record, ["Transaction ID", "Receipt No", "Receipt Number", "Reference", "Ref", "Invoice No", "رقم العملية", "رقم الفاتورة"]);

    const date = parseDateValue(rawDate) ?? "";
    const liters = parseNum(rawLiters);
    const cost = parseNum(rawCost);
    const parsedOdo = parseNum(rawOdo);

    const matchedVehicle =
      (rawTag ? byTag.get(normalizePlate(rawTag)) : undefined) ??
      (rawPlate ? byPlate.get(normalizePlate(rawPlate)) : undefined);

    const odometerKm =
      !Number.isNaN(parsedOdo) && parsedOdo >= 0
        ? Math.round(parsedOdo)
        : matchedVehicle?.odometerKm ?? 0;

    const externalRef =
      rawRef ||
      (matchedVehicle && date && !Number.isNaN(liters) && !Number.isNaN(cost)
        ? `waie:${normalizePlate(matchedVehicle.plateNumber)}:${date}:${liters.toFixed(2)}:${cost.toFixed(2)}`
        : "");

    if (externalRef) candidateRefs.push(externalRef);

    return {
      rowNumber,
      externalRef,
      rawPlate,
      rawTag,
      matchedVehicle,
      date,
      liters,
      cost,
      odometerKm,
      station: rawStation.slice(0, 120),
      fuelGrade: rawGrade.slice(0, 40),
    };
  });

  const existingLogs = candidateRefs.length
    ? await FuelLog.find({ externalRef: { $in: candidateRefs } }).select("externalRef").lean()
    : [];
  const existingSet = new Set(existingLogs.map((l) => (l as { externalRef?: string }).externalRef).filter(Boolean));
  const seenInFile = new Set<string>();

  const rows: WaiePreviewRow[] = parsedDrafts.map((item) => {
    let status: WaiePreviewRow["status"] = "ready";
    let reason = "";

    if (!item.matchedVehicle) {
      status = "error";
      reason = item.rawPlate || item.rawTag ? `Vehicle not found (${item.rawPlate || item.rawTag})` : "Missing plate number or WAIE tag";
    } else if (!item.date) {
      status = "error";
      reason = "Invalid or missing date";
    } else if (Number.isNaN(item.liters) || item.liters <= 0) {
      status = "error";
      reason = "Liters must be greater than 0";
    } else if (Number.isNaN(item.cost) || item.cost < 0) {
      status = "error";
      reason = "Invalid cost amount";
    } else if (item.externalRef && existingSet.has(item.externalRef)) {
      status = "duplicate";
      reason = "Already imported";
    } else if (item.externalRef && seenInFile.has(item.externalRef)) {
      status = "duplicate";
      reason = "Duplicate row in file";
    }

    if (status === "ready" && item.externalRef) {
      seenInFile.add(item.externalRef);
    }

    return {
      rowNumber: item.rowNumber,
      externalRef: item.externalRef,
      plateNumber: item.matchedVehicle?.plateNumber ?? item.rawPlate,
      waieTagId: item.rawTag,
      vehicleId: item.matchedVehicle ? String(item.matchedVehicle._id) : null,
      vehicleLabel: item.matchedVehicle
        ? item.matchedVehicle.name || `${item.matchedVehicle.make} ${item.matchedVehicle.modelName}`
        : "",
      date: item.date,
      liters: Number.isNaN(item.liters) ? 0 : Number(item.liters.toFixed(2)),
      cost: Number.isNaN(item.cost) ? 0 : Number(item.cost.toFixed(2)),
      odometerKm: item.odometerKm,
      station: item.station,
      fuelGrade: item.fuelGrade,
      status,
      reason,
    };
  });

  const summary = {
    total: rows.length,
    ready: rows.filter((r) => r.status === "ready").length,
    duplicates: rows.filter((r) => r.status === "duplicate").length,
    errors: rows.filter((r) => r.status === "error").length,
  };

  return { summary, rows };
}

export const waieCommitBody = z.object({
  rows: z
    .array(
      z.object({
        vehicleId: z.string().regex(/^[a-f\d]{24}$/i),
        date: z.coerce.date(),
        liters: z.coerce.number().positive(),
        cost: z.coerce.number().min(0),
        odometerKm: z.coerce.number().int().min(0).default(0),
        station: z.string().trim().max(120).optional().default("Aldrees WAIE"),
        fuelGrade: z.string().trim().max(40).optional().default(""),
        externalRef: z.string().trim().max(120).optional(),
      }),
    )
    .min(1)
    .max(2000),
});

export async function commitWaieFuelImport(input: z.infer<typeof waieCommitBody>) {
  const vehicleIds = Array.from(new Set(input.rows.map((r) => r.vehicleId)));
  const vehicles = await Vehicle.find({ _id: { $in: vehicleIds } }).select("_id currentDriverId").lean();
  const vehicleMap = new Map(vehicles.map((v) => [String(v._id), v]));

  let imported = 0;
  let skipped = 0;
  const maxOdoByVehicle = new Map<string, number>();

  for (const row of input.rows) {
    const vehicle = vehicleMap.get(row.vehicleId);
    if (!vehicle) {
      skipped += 1;
      continue;
    }
    try {
      await FuelLog.create({
        vehicleId: vehicle._id,
        driverId: vehicle.currentDriverId ?? undefined,
        date: row.date,
        liters: row.liters,
        costHalalas: sarToHalalas(row.cost),
        odometerKm: row.odometerKm,
        station: row.station || "Aldrees WAIE",
        fuelGrade: row.fuelGrade || undefined,
        externalRef: row.externalRef || undefined,
        source: "waie_import",
        approvalStatus: "approved",
      });
      imported += 1;
      const prevMax = maxOdoByVehicle.get(row.vehicleId) ?? 0;
      if (row.odometerKm > prevMax) maxOdoByVehicle.set(row.vehicleId, row.odometerKm);
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && (err as { code: number }).code === 11000) {
        skipped += 1;
        continue;
      }
      throw err;
    }
  }

  for (const [vehicleId, odo] of maxOdoByVehicle.entries()) {
    if (odo > 0) await bumpOdometer(vehicleId, odo);
  }

  return { imported, skipped };
}
