import { useState, useMemo, useEffect, useCallback } from "react";
import { priceSheet as defaultPriceSheet, PriceItem } from "@/data/priceSheet";
import {
  adminLogin,
  adminLogout,
  checkAdminSession,
  claimQuotationNumber,
  createCatalogItem,
  deleteSavedQuote,
  fetchCatalog,
  fetchSavedQuote,
  initializeCatalog,
  listSavedQuotes,
  peekQuotationNumber,
  removeCatalogItem,
  resetCatalog as resetSharedCatalog,
  seedQuotationCounter,
  updateCatalogItem as updateSharedCatalogItem,
  uploadQuoteData,
  uploadQuotePdf,
  type SavedQuoteSummary,
} from "@/lib/catalogApi";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Trash2, Plus, FileDown, Search, Settings, X, Pencil, GripVertical } from "lucide-react";
import { generateQuotePDF } from "./generateQuotePDF";
import { catalogToCsv, parseCatalogCsv } from "@/lib/catalogCsv";
import { toast } from "sonner";
import msLogo from "@/assets/mount-sinai-logo.jpg";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

export interface QuoteLineItem {
  id: string;
  resource: string;
  type: string;
  itemName: string;
  qty: number;
  unitPrice: number;
  notes: string;
}

export interface QuoteInfo {
  quotationNumber: string;
  application: string;
  quoteFrom: string;
  issuer: string;
  date: string;
  validUntil: string;
  attention: string;
  projectFund: string;
  numberOfMonths: string;
}

function readLegacyQuotationCounter(): number {
  try {
    return parseInt(localStorage.getItem("quotationCounter") || "0", 10) || 0;
  } catch {
    return 0;
  }
}

function formatDate(d: Date): string {
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
}

function getValidUntil(dateStr: string): string {
  try {
    const parts = dateStr.split("/");
    if (parts.length === 3) {
      const d = new Date(parseInt(parts[2]), parseInt(parts[0]) - 1, parseInt(parts[1]));
      if (!isNaN(d.getTime())) {
        d.setDate(d.getDate() + 60);
        return formatDate(d);
      }
    }
    const d = new Date(dateStr);
    if (!isNaN(d.getTime())) {
      d.setDate(d.getDate() + 60);
      return formatDate(d);
    }
  } catch {}
  const d = new Date();
  d.setDate(d.getDate() + 60);
  return formatDate(d);
}

const CATEGORY_MIGRATIONS: Record<string, string> = {
  "Compute": "Compute: PaaS",
  "Compute-On Prem": "Compute: On-Prem",
  "Compute-VM": "Compute: Cloud",
  "Disk": "Disk: On-Prem",
  "Managed Disk": "Managed Disk: Cloud",
};

function migrateCatalogCategories(items: PriceItem[]): PriceItem[] {
  return items.map((item) => ({
    ...item,
    category: CATEGORY_MIGRATIONS[item.category] || item.category,
  }));
}

function isPriceItem(value: unknown): value is PriceItem {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.item === "string" &&
    typeof item.unitPrice === "number" &&
    typeof item.category === "string"
  );
}

function loadLegacyCatalog(): PriceItem[] {
  let stored: string | null;
  try {
    stored = localStorage.getItem("priceCatalog");
  } catch (error) {
    console.warn("Could not read the saved local catalog; using the default catalog.", error);
    return defaultPriceSheet;
  }
  if (!stored) return defaultPriceSheet;

  try {
    const parsed: unknown = JSON.parse(stored);
    if (Array.isArray(parsed) && parsed.every(isPriceItem)) {
      return migrateCatalogCategories(parsed);
    }
    console.warn("The saved local catalog is invalid; using the default catalog.");
  } catch (error) {
    console.warn("Could not parse the saved local catalog; using the default catalog.", error);
  }
  return defaultPriceSheet;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "An unexpected error occurred.";
}

const QuoteBuilder = () => {
  const [catalog, setCatalog] = useState<PriceItem[]>([]);
  const [catalogStatus, setCatalogStatus] = useState<"loading" | "ready" | "error">("loading");
  const [catalogError, setCatalogError] = useState("");
  const [lineItems, setLineItems] = useState<QuoteLineItem[]>([]);
  const now = formatDate(new Date());
  const [quoteInfo, setQuoteInfo] = useState<QuoteInfo>(() => ({
    quotationNumber: "",
    application: "",
    quoteFrom: "",
    issuer: "Cloud Architect & Engineering",
    date: now,
    validUntil: getValidUntil(now),
    attention: "",
    projectFund: "",
    numberOfMonths: "12",
  }));

  // Catalog management state
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<PriceItem | null>(null);
  const [newItem, setNewItem] = useState<PriceItem>({ item: "", unitPrice: 0, category: "" });
  const [catalogSearch, setCatalogSearch] = useState("");

  const catalogCategories = useMemo(() => [...new Set(catalog.map((p) => p.category))].sort(), [catalog]);

  const [isAdmin, setIsAdmin] = useState(false);
  const [adminPassword, setAdminPassword] = useState("");

  useEffect(() => {
    checkAdminSession()
      .then(setIsAdmin)
      .catch((error) => console.warn("Could not verify the admin session.", error));
  }, []);

  const handleAdminLogin = async () => {
    try {
      await adminLogin(adminPassword);
      setIsAdmin(true);
      setAdminPassword("");
      toast.success("Signed in as admin.");
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const handleAdminLogout = () => {
    adminLogout();
    setIsAdmin(false);
    setEditingItem(null);
    setSavedQuotes([]);
  };

  const [savedQuotes, setSavedQuotes] = useState<SavedQuoteSummary[]>([]);
  const [importOpen, setImportOpen] = useState(false);

  const removeSavedQuote = async (number: string) => {
    if (!window.confirm(`Permanently delete quote ${number} and its PDF? This cannot be undone.`)) return;
    try {
      await deleteSavedQuote(number);
      setSavedQuotes((prev) => prev.filter((q) => q.number !== number));
      toast.success(`Deleted quote ${number}.`);
    } catch (error) {
      toast.error(`Could not delete quote: ${errorMessage(error)}`);
    }
  };

  const loadSavedQuotes = async () => {
    try {
      setSavedQuotes(await listSavedQuotes());
    } catch (error) {
      toast.error(`Could not load saved quotes: ${errorMessage(error)}`);
    }
  };

  const importQuote = async (number: string) => {
    if (lineItems.length > 0 && !window.confirm("Replace the current quote with the selected saved quote?")) return;
    try {
      const data = await fetchSavedQuote(number);
      const today = formatDate(new Date());
      const str = (v: unknown) => (typeof v === "string" ? v : "");
      const info = data.quoteInfo;
      setQuoteInfo((prev) => ({
        ...prev,
        quoteFrom: str(info.quoteFrom),
        issuer: str(info.issuer) || prev.issuer,
        attention: str(info.attention),
        application: str(info.application),
        projectFund: str(info.projectFund),
        numberOfMonths: str(info.numberOfMonths) || prev.numberOfMonths,
        quotationNumber: "",
        date: today,
        validUntil: getValidUntil(today),
      }));
      setLineItems(
        data.lineItems.map((l) => ({
          id: typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2) + Date.now().toString(36),
          resource: str(l.resource),
          type: str(l.type),
          itemName: str(l.itemName),
          qty: Number(l.qty) || 0,
          unitPrice: Number(l.unitPrice) || 0,
          notes: str(l.notes),
        })),
      );
      void refreshQuotationNumber();
      toast.success(`Imported quote ${number}. Export to save it as a new quote.`);
    } catch (error) {
      toast.error(`Could not import quote: ${errorMessage(error)}`);
    }
  };

  // A rejected request means the admin session expired
  const handleWriteError = async (action: string, error: unknown) => {
    const message = errorMessage(error);
    toast.error(`Could not ${action}: ${message}`);
    if (/login required/i.test(message)) setIsAdmin(false);
    await refreshCatalog();
  };

  const refreshCatalog = useCallback(async () => {
    setCatalogStatus("loading");
    setCatalogError("");
    try {
      let result = await fetchCatalog();
      if (!result.initialized) {
        await initializeCatalog(loadLegacyCatalog());
        result = await fetchCatalog();
      }
      setCatalog(result.items);
      setCatalogStatus("ready");
    } catch (error) {
      const message = errorMessage(error);
      setCatalogError(message);
      setCatalogStatus("error");
      toast.error(`Unable to load the shared catalog: ${message}`);
    }
  }, []);

  useEffect(() => {
    void refreshCatalog();
  }, [refreshCatalog]);

  const refreshQuotationNumber = useCallback(async () => {
    try {
      const legacy = readLegacyQuotationCounter();
      let number: string;
      if (legacy > 0) {
        number = await seedQuotationCounter(legacy);
        try {
          localStorage.removeItem("quotationCounter");
        } catch (error) {
          console.warn("Could not clear the old local quotation counter.", error);
        }
      } else {
        number = await peekQuotationNumber();
      }
      setQuoteInfo((p) => ({ ...p, quotationNumber: number }));
    } catch (error) {
      toast.error(`Unable to load the quotation number: ${errorMessage(error)}`);
    }
  }, []);

  useEffect(() => {
    void refreshQuotationNumber();
  }, [refreshQuotationNumber]);

  // Update validUntil when date changes
  const updateDate = (dateStr: string) => {
    setQuoteInfo((p) => ({ ...p, date: dateStr, validUntil: getValidUntil(dateStr) }));
  };

  // Item picker state
  const [searchTerm, setSearchTerm] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");

  const filteredItems = useMemo(() => {
    return catalog.filter((item) => {
      const matchesSearch = item.item.toLowerCase().includes(searchTerm.toLowerCase());
      const matchesCategory = categoryFilter === "all" || item.category === categoryFilter;
      return matchesSearch && matchesCategory;
    });
  }, [searchTerm, categoryFilter, catalog]);

  const addItem = (item: PriceItem) => {
    const newLineItem: QuoteLineItem = {
      id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2) + Date.now().toString(36),
      resource: "",
      type: item.category,
      itemName: item.item,
      qty: 1,
      unitPrice: item.unitPrice,
      notes: "",
    };
    setLineItems((prev) => [...prev, newLineItem]);
    toast.success(`Added: ${item.item}`);
  };

  const updateLineItem = (id: string, field: keyof QuoteLineItem, value: string | number) => {
    setLineItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, [field]: value } : item))
    );
  };

  const removeLineItem = (id: string) => {
    setLineItems((prev) => prev.filter((item) => item.id !== id));
  };

  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  const moveLineItem = (fromId: string, toId: string) => {
    if (fromId === toId) return;
    setLineItems((prev) => {
      const from = prev.findIndex((i) => i.id === fromId);
      const to = prev.findIndex((i) => i.id === toId);
      if (from < 0 || to < 0) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  };

  // Catalog CRUD
  const addCatalogItem = async () => {
    if (catalogStatus !== "ready") {
      toast.error("The shared catalog is not available.");
      return;
    }
    if (!newItem.item.trim() || !newItem.category.trim()) {
      toast.error("Item name and category are required.");
      return;
    }
    if (catalog.some((c) => c.item.toLowerCase() === newItem.item.trim().toLowerCase())) {
      toast.error("An item with this name already exists.");
      return;
    }
    try {
      const item = {
        ...newItem,
        item: newItem.item.trim(),
        category: newItem.category.trim(),
      };
      setCatalog(await createCatalogItem(item));
      setNewItem({ item: "", unitPrice: 0, category: "" });
      toast.success("Item added to shared catalog.");
    } catch (error) {
      await handleWriteError("add catalog item", error);
    }
  };

  const updateCatalogItem = async () => {
    if (catalogStatus !== "ready") {
      toast.error("The shared catalog is not available.");
      return;
    }
    if (!editingItem) return;
    try {
      setCatalog(await updateSharedCatalogItem(editingItem.item, editingItem));
      setEditingItem(null);
      toast.success("Shared catalog item updated.");
    } catch (error) {
      await handleWriteError("update catalog item", error);
    }
  };

  const deleteCatalogItem = async (itemName: string) => {
    if (catalogStatus !== "ready") {
      toast.error("The shared catalog is not available.");
      return;
    }
    try {
      setCatalog(await removeCatalogItem(itemName));
      toast.success("Item removed from shared catalog.");
    } catch (error) {
      await handleWriteError("remove catalog item", error);
    }
  };

  const resetCatalog = async () => {
    if (catalogStatus !== "ready") {
      toast.error("The shared catalog is not available.");
      return;
    }
    try {
      setCatalog(await resetSharedCatalog(defaultPriceSheet));
      toast.success("Shared catalog reset to defaults.");
    } catch (error) {
      await handleWriteError("reset catalog", error);
    }
  };

  const downloadCatalog = () => {
    const blob = new Blob([catalogToCsv(catalog)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "catalog.csv";
    link.click();
    URL.revokeObjectURL(url);
  };

  const uploadCatalog = async (file: File | undefined) => {
    if (!file) return;
    try {
      const items = parseCatalogCsv(await file.text());
      if (!window.confirm(`Replace the entire shared catalog with ${items.length} items from "${file.name}"?`)) return;
      setCatalog(await resetSharedCatalog(items));
      toast.success(`Catalog replaced with ${items.length} items.`);
    } catch (error) {
      if (error instanceof Error && /^(Line \d|The file|The header)/.test(error.message)) {
        toast.error(error.message);
      } else {
        await handleWriteError("upload catalog", error);
      }
    }
  };

  const filteredCatalogItems = useMemo(() => {
    if (!catalogSearch) return catalog;
    return catalog.filter((c) => c.item.toLowerCase().includes(catalogSearch.toLowerCase()));
  }, [catalog, catalogSearch]);

  const isOneTimeItem = (item: QuoteLineItem) => item.itemName.startsWith("On-Premise Disk");

  const recurringItems = lineItems.filter((i) => !isOneTimeItem(i));
  const oneTimeItems = lineItems.filter((i) => isOneTimeItem(i));

  const recurringMonthly = recurringItems.reduce((sum, item) => sum + item.qty * item.unitPrice, 0);
  const oneTimeMonthly = oneTimeItems.reduce((sum, item) => sum + item.qty * item.unitPrice, 0);
  const monthlyTotal = recurringMonthly + oneTimeMonthly;
  const months = parseInt(quoteInfo.numberOfMonths) || 12;
  const total = recurringMonthly * months + oneTimeMonthly;

  const handleGeneratePDF = async () => {
    if (lineItems.length === 0) {
      toast.error("Add at least one item to generate a quote.");
      return;
    }
    let currentNumber: string;
    try {
      currentNumber = await claimQuotationNumber();
    } catch (error) {
      toast.error(`Could not reserve a quotation number: ${errorMessage(error)}`);
      return;
    }
    const infoWithNumber = { ...quoteInfo, quotationNumber: currentNumber };
    const pdf = await generateQuotePDF(lineItems, infoWithNumber);
    try {
      await uploadQuotePdf(currentNumber, quoteInfo.application, pdf);
    } catch (error) {
      toast.error(`PDF downloaded, but the server copy could not be saved: ${errorMessage(error)}`);
    }
    try {
      await uploadQuoteData(currentNumber, {
        quoteInfo: infoWithNumber as unknown as Record<string, unknown>,
        lineItems: lineItems as unknown as Record<string, unknown>[],
      });
    } catch (error) {
      toast.error(`Quote data could not be saved for import: ${errorMessage(error)}`);
    }
    // Update displayed number to the next shared number
    await refreshQuotationNumber();
    toast.success("PDF generated successfully!");
  };

  return (
    <div className="min-h-screen bg-background">
      {/* Header */}
      <header className="border-b border-border bg-card sticky top-0 z-10">
        <div className="max-w-[1400px] mx-auto px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-4">
            <img src={msLogo} alt="Mount Sinai Health System" className="h-16 w-auto" />
            <div>
              <h1 className="text-2xl font-bold text-foreground tracking-tight">Azure and On-Prem Quote Generator</h1>
              <p className="text-sm text-muted-foreground mt-0.5">Build and export cloud infrastructure quotes</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {isAdmin && (
              <Popover
                open={importOpen}
                onOpenChange={(open) => {
                  setImportOpen(open);
                  if (open) void loadSavedQuotes();
                }}
              >
                <PopoverTrigger asChild>
                  <Button variant="outline" className="w-[190px] justify-between font-normal">
                    Import Quote
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-[420px] p-0" align="end">
                  <Command>
                    <CommandInput placeholder="Search number, application, date…" />
                    <CommandList>
                      <CommandEmpty>No saved quotes found.</CommandEmpty>
                      <CommandGroup>
                        {savedQuotes.map((q) => (
                          <CommandItem
                            key={q.number}
                            value={`${q.number} ${q.application} ${q.date}`}
                            onSelect={() => {
                              setImportOpen(false);
                              void importQuote(q.number);
                            }}
                            className="flex items-center justify-between gap-2"
                          >
                            <span className="truncate">
                              {q.number} – {q.application || "No application"} – {q.date}
                            </span>
                            <button
                              type="button"
                              aria-label={`Delete quote ${q.number}`}
                              className="shrink-0 text-muted-foreground hover:text-destructive"
                              onClick={(e) => {
                                e.stopPropagation();
                                void removeSavedQuote(q.number);
                              }}
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </CommandItem>
                        ))}
                      </CommandGroup>
                    </CommandList>
                  </Command>
                </PopoverContent>
              </Popover>
            )}
            <Dialog open={catalogOpen} onOpenChange={setCatalogOpen}>
              <DialogTrigger asChild>
                <Button variant="outline" className="gap-2">
                  <Settings className="w-4 h-4" />
                  Manage Catalog
                </Button>
              </DialogTrigger>
              <DialogContent className="max-w-3xl max-h-[85vh] flex flex-col">
                <DialogHeader>
                  <DialogTitle>Price Catalog Management</DialogTitle>
                </DialogHeader>

                {catalogStatus !== "ready" && (
                  <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm" role="status">
                    <span>
                      {catalogStatus === "loading"
                        ? "Loading the shared catalog..."
                        : `Shared catalog unavailable: ${catalogError}`}
                    </span>
                    {catalogStatus === "error" && (
                      <Button variant="outline" size="sm" onClick={() => void refreshCatalog()}>
                        Retry
                      </Button>
                    )}
                  </div>
                )}

                {/* Admin login */}
                {isAdmin ? (
                  <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
                    <span>Signed in as admin</span>
                    <Button variant="outline" size="sm" onClick={handleAdminLogout}>Log out</Button>
                  </div>
                ) : (
                  <form
                    className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2"
                    onSubmit={(e) => { e.preventDefault(); void handleAdminLogin(); }}
                  >
                    <span className="text-sm text-muted-foreground shrink-0">Admin login required to change the catalog</span>
                    <Input type="password" placeholder="Admin password" value={adminPassword} onChange={(e) => setAdminPassword(e.target.value)} className="h-8" autoComplete="current-password" />
                    <Button type="submit" size="sm" disabled={!adminPassword}>Log in</Button>
                  </form>
                )}

                {/* Add new item */}
                {isAdmin && (
                <div className="border border-border rounded-lg p-4 space-y-3">
                  <h3 className="text-sm font-semibold text-foreground">Add New Item</h3>
                  <div className="grid grid-cols-3 gap-3">
                    <Input placeholder="Item name" value={newItem.item} onChange={(e) => setNewItem((p) => ({ ...p, item: e.target.value }))} />
                    <Input placeholder="Category" value={newItem.category} onChange={(e) => setNewItem((p) => ({ ...p, category: e.target.value }))} />
                    <div className="flex gap-2">
                      <Input type="number" placeholder="Unit Price" value={newItem.unitPrice || ""} onChange={(e) => setNewItem((p) => ({ ...p, unitPrice: parseFloat(e.target.value) || 0 }))} />
                      <Button onClick={() => void addCatalogItem()} size="sm" className="shrink-0" disabled={catalogStatus !== "ready"}>
                        <Plus className="w-4 h-4" />
                      </Button>
                    </div>
                  </div>
                </div>
                )}

                {/* Search & Reset */}
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                    <Input placeholder="Search catalog..." value={catalogSearch} onChange={(e) => setCatalogSearch(e.target.value)} className="pl-9" />
                  </div>
                  {isAdmin && (
                    <>
                      <Button variant="outline" size="sm" onClick={downloadCatalog} disabled={catalogStatus !== "ready"}>Download CSV</Button>
                      <Button variant="outline" size="sm" asChild disabled={catalogStatus !== "ready"}>
                        <label className="cursor-pointer">
                          Upload CSV
                          <input
                            type="file"
                            accept=".csv,text/csv"
                            className="hidden"
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              e.target.value = "";
                              void uploadCatalog(file);
                            }}
                          />
                        </label>
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => void resetCatalog()} disabled={catalogStatus !== "ready"}>Reset to Defaults</Button>
                    </>
                  )}
                </div>

                {/* Catalog list */}
                <div className="flex-1 overflow-y-auto space-y-1 min-h-0">
                  {catalogStatus === "loading" ? (
                    <p className="py-6 text-center text-sm text-muted-foreground">Loading shared catalog...</p>
                  ) : catalogStatus === "error" ? null : filteredCatalogItems.map((item) => (
                    <div key={item.item} className="flex items-center gap-2 px-3 py-2 rounded-md border border-border/50 hover:bg-muted/30 text-sm">
                      {editingItem?.item === item.item ? (
                        <>
                          <Input value={editingItem.category} onChange={(e) => setEditingItem((p) => p ? { ...p, category: e.target.value } : p)} className="h-7 text-xs flex-1" />
                          <Input type="number" value={editingItem.unitPrice} onChange={(e) => setEditingItem((p) => p ? { ...p, unitPrice: parseFloat(e.target.value) || 0 } : p)} className="h-7 text-xs w-24" />
                          <Button size="sm" variant="ghost" onClick={() => void updateCatalogItem()} className="h-7 px-2 text-xs">Save</Button>
                          <Button size="sm" variant="ghost" onClick={() => setEditingItem(null)} className="h-7 px-2 text-xs"><X className="w-3 h-3" /></Button>
                        </>
                      ) : (
                        <>
                          <span className="flex-1 truncate font-medium text-foreground">{item.item}</span>
                          <span className="text-xs text-muted-foreground w-28 truncate">{item.category}</span>
                          <span className="text-xs font-mono text-primary w-20 text-right">${item.unitPrice.toFixed(2)}</span>
                          {isAdmin && (
                            <>
                              <button onClick={() => setEditingItem({ ...item })} className="p-1 rounded hover:bg-accent text-muted-foreground">
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button onClick={() => void deleteCatalogItem(item.item)} className="p-1 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive">
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </>
                          )}
                        </>
                      )}
                    </div>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">{catalog.length} items in catalog</p>
              </DialogContent>
            </Dialog>

            <Button onClick={handleGeneratePDF} className="gap-2 bg-primary text-primary-foreground hover:bg-primary/90">
              <FileDown className="w-4 h-4" />
              Export PDF
            </Button>
          </div>
        </div>
      </header>

      <div className="max-w-[1400px] mx-auto px-6 py-6 grid grid-cols-1 lg:grid-cols-[340px_1fr] gap-6">
        {/* Left Panel: Item Picker */}
        <aside className="space-y-4">
          <div className="bg-card rounded-lg border border-border p-4 space-y-3 sticky top-[93px]">
            <h2 className="font-semibold text-foreground text-sm uppercase tracking-wider">Price Catalog</h2>
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
              <Input
                placeholder="Search items..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="pl-9 bg-background"
              />
            </div>
            <Select value={categoryFilter} onValueChange={setCategoryFilter}>
              <SelectTrigger className="bg-background">
                <SelectValue placeholder="All Categories" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Categories</SelectItem>
                {catalogCategories.map((cat) => (
                  <SelectItem key={cat} value={cat}>{cat}</SelectItem>
                ))}
              </SelectContent>
            </Select>

            <div className="max-h-[calc(100vh-320px)] overflow-y-auto space-y-1 pr-1">
              {catalogStatus === "loading" ? (
                <p className="text-sm text-muted-foreground text-center py-8">Loading shared catalog...</p>
              ) : catalogStatus === "error" ? (
                <div className="space-y-2 py-8 text-center">
                  <p className="text-sm text-muted-foreground">Shared catalog unavailable.</p>
                  <Button variant="outline" size="sm" onClick={() => void refreshCatalog()}>Retry</Button>
                </div>
              ) : filteredItems.map((item) => (
                <button
                  key={item.item}
                  onClick={() => addItem(item)}
                  className="w-full text-left px-3 py-2.5 rounded-md hover:bg-accent transition-colors group border border-transparent hover:border-border"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium text-foreground mr-2 break-words">{item.item.startsWith(item.category + " - ") ? item.item.slice(item.category.length + 3) : item.item}</span>
                    <Plus className="w-4 h-4 text-muted-foreground opacity-0 group-hover:opacity-100 shrink-0" />
                  </div>
                  <div className="flex items-center justify-between mt-1">
                    <span className="text-xs text-muted-foreground">{item.category}</span>
                    <span className="text-xs font-mono text-primary font-medium">${item.unitPrice.toFixed(2)}/mo</span>
                  </div>
                </button>
              ))}
              {catalogStatus === "ready" && filteredItems.length === 0 && (
                <p className="text-sm text-muted-foreground text-center py-8">No items found</p>
              )}
            </div>
          </div>
        </aside>

        {/* Right Panel: Quote */}
        <main className="space-y-6">
          {/* Quote Info */}
          <div className="bg-card rounded-lg border border-border p-5">
            <h2 className="font-semibold text-foreground text-sm uppercase tracking-wider mb-4">Quote Details</h2>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-1 block">Quotation #</label>
                <Input value={quoteInfo.quotationNumber} readOnly className="bg-muted/50 cursor-not-allowed font-mono" />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-1 block">Application</label>
                <Input value={quoteInfo.application} onChange={(e) => setQuoteInfo((p) => ({ ...p, application: e.target.value }))} />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-1 block">Quote From</label>
                <Input value={quoteInfo.quoteFrom} onChange={(e) => setQuoteInfo((p) => ({ ...p, quoteFrom: e.target.value }))} />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-1 block">Issuer</label>
                <Input value={quoteInfo.issuer} onChange={(e) => setQuoteInfo((p) => ({ ...p, issuer: e.target.value }))} />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-1 block">Attention</label>
                <Input value={quoteInfo.attention} onChange={(e) => setQuoteInfo((p) => ({ ...p, attention: e.target.value }))} />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-1 block">Project Fund #</label>
                <Input value={quoteInfo.projectFund} onChange={(e) => setQuoteInfo((p) => ({ ...p, projectFund: e.target.value }))} />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-1 block">Number of Months</label>
                <Input type="number" value={quoteInfo.numberOfMonths} onChange={(e) => setQuoteInfo((p) => ({ ...p, numberOfMonths: e.target.value }))} />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-1 block">Created On</label>
                <Input value={quoteInfo.date} onChange={(e) => updateDate(e.target.value)} />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground mb-1 block">Valid Until</label>
                <Input value={quoteInfo.validUntil} readOnly className="bg-muted/50 cursor-not-allowed" />
              </div>
            </div>
          </div>

          {/* Line Items Table */}
          <div className="bg-card rounded-lg border border-border overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-primary text-primary-foreground">
                    <th className="px-1 py-2.5 w-6"></th>
                    <th className="px-3 py-2.5 text-left font-medium">Resource</th>
                    <th className="px-3 py-2.5 text-left font-medium">Type</th>
                    <th className="px-3 py-2.5 text-left font-medium">Item</th>
                    <th className="px-3 py-2.5 text-center font-medium w-20">Qty</th>
                    <th className="px-3 py-2.5 text-right font-medium w-24">Unit $</th>
                    <th className="px-3 py-2.5 text-right font-medium w-28">Monthly $</th>
                    <th className="px-3 py-2.5 text-left font-medium">Notes</th>
                    <th className="px-3 py-2.5 w-10"></th>
                  </tr>
                </thead>
                <tbody>
                  {lineItems.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="text-center py-12 text-muted-foreground">
                        Select items from the catalog to build your quote
                      </td>
                    </tr>
                  ) : (
                    lineItems.map((item, idx) => (
                      <tr
                        key={item.id}
                        className={`${idx % 2 === 0 ? "bg-card" : "bg-muted/30"} ${dragId === item.id ? "opacity-40" : ""} ${dragOverId === item.id && dragId !== item.id ? "outline outline-2 -outline-offset-2 outline-primary" : ""}`}
                        onDragOver={(e) => {
                          if (!dragId) return;
                          e.preventDefault();
                          setDragOverId(item.id);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          if (dragId) moveLineItem(dragId, item.id);
                          setDragId(null);
                          setDragOverId(null);
                        }}
                      >
                        <td className="px-1 py-1.5 w-6">
                          <span
                            draggable
                            title="Drag to reorder"
                            aria-label="Drag to reorder"
                            className="flex cursor-grab items-center text-muted-foreground active:cursor-grabbing"
                            onDragStart={(e) => {
                              setDragId(item.id);
                              e.dataTransfer.effectAllowed = "move";
                              const row = e.currentTarget.closest("tr");
                              if (row) e.dataTransfer.setDragImage(row, 0, 0);
                            }}
                            onDragEnd={() => {
                              setDragId(null);
                              setDragOverId(null);
                            }}
                          >
                            <GripVertical className="w-4 h-4" />
                          </span>
                        </td>
                        <td className="px-2 py-1.5">
                          <Input
                            value={item.resource}
                            onChange={(e) => updateLineItem(item.id, "resource", e.target.value)}
                            placeholder="Resource name"
                            className="h-8 text-sm border-border/50"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <Input
                            value={item.type}
                            onChange={(e) => updateLineItem(item.id, "type", e.target.value)}
                            placeholder="Type"
                            className="h-8 text-sm border-border/50"
                          />
                        </td>
                        <td className="px-3 py-1.5 text-foreground font-medium" title={item.itemName}>
                          {item.itemName.startsWith(item.type + " - ") ? item.itemName.slice(item.type.length + 3) : item.itemName}
                        </td>
                        <td className="px-2 py-1.5">
                          <Input
                            type="number"
                            min={1}
                            value={item.qty}
                            onChange={(e) => updateLineItem(item.id, "qty", parseInt(e.target.value) || 1)}
                            className="h-8 text-sm text-center border-border/50"
                          />
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono text-foreground">
                          ${item.unitPrice.toFixed(2)}
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono font-semibold text-foreground">
                          ${(item.qty * item.unitPrice).toFixed(2)}
                        </td>
                        <td className="px-2 py-1.5">
                          <Input
                            value={item.notes}
                            onChange={(e) => updateLineItem(item.id, "notes", e.target.value)}
                            placeholder="Notes"
                            className="h-8 text-sm border-border/50"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <button
                            onClick={() => removeLineItem(item.id)}
                            className="p-1 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Summary */}
          {lineItems.length > 0 && (
            <div className="bg-card rounded-lg border border-border p-5 max-w-md">
              <h2 className="font-semibold text-foreground text-sm uppercase tracking-wider mb-3">Summary</h2>
              <div className="space-y-2 text-sm">
                {recurringItems.length > 0 && (
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Monthly Total</span>
                    <span className="font-mono font-semibold text-foreground">${monthlyTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Number of Months</span>
                  <span className="font-mono text-foreground">{months}</span>
                </div>
                {oneTimeItems.length > 0 && (
                  <div className="flex justify-between">
                    <span className="font-bold text-foreground">Total</span>
                    <span className="font-mono font-bold text-foreground">${total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                  </div>
                )}
                <div className="border-t border-border pt-2 flex justify-between">
                  <span className="font-bold text-foreground">1 Time Funding</span>
                  <span className="font-mono font-bold text-primary text-lg">${total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                </div>
              </div>
            </div>
          )}

          {/* Disclaimer */}
          <div className="mt-6 rounded-md border border-amber-400/50 bg-amber-50 dark:bg-amber-950/20 dark:border-amber-700/50 px-4 py-2.5 flex items-center gap-2.5">
            <span className="text-amber-500 text-base leading-none shrink-0">⚠️</span>
            <p className="text-xs text-amber-700 dark:text-amber-400">
              FinOps approval is mandatory before sharing the quote with the application team.
            </p>
          </div>
        </main>
      </div>
    </div>
  );
};

export default QuoteBuilder;
