const { AppDataSource } = require("../db");
const { Article } = require("../entities/Article");
const { Fournisseur } = require("../entities/Fournisseur");
const { Categorie } = require("../entities/Categorie");
const { StockDepot } = require("../entities/StockDepot");
const { Depot } = require("../entities/Depot");
const multer = require("multer");
const path = require("path");
const fs = require("fs");

// ─────────────────────────────────────────────────────────────────
// IMAGE HELPERS
// ─────────────────────────────────────────────────────────────────

/**
 * Normalise any stored image value to a clean relative web path.
 * Works regardless of what was previously stored:
 *   "C:\\...\\uploads\\articles\\x.jpg"  →  "uploads/articles/x.jpg"
 *   "/home/.../uploads/articles/x.jpg"  →  "uploads/articles/x.jpg"
 *   "https://royallumiere.tn/uploads/…" →  "uploads/articles/x.jpg"
 *   "uploads/articles/x.jpg"            →  "uploads/articles/x.jpg"  (already fine)
 * The FRONTEND is responsible for prepending the server origin.
 */
function toRelativePath(p) {
  if (!p) return null;
  const s = p.replace(/\\/g, "/");
  const match = s.match(/uploads\/.*/i);
  return match ? match[0] : s;
}


// ─────────────────────────────────────────────────────────────────
// MULTER – saves to absolute disk path, stores relative in DB
// ─────────────────────────────────────────────────────────────────
const UPLOAD_ROOT = path.join(__dirname, "..", "uploads");

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(UPLOAD_ROOT, "articles");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const suffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, "article-" + suffix + path.extname(file.originalname));
  },
});

const upload = multer({
  storage,
  fileFilter: (req, file, cb) =>
    file.mimetype.startsWith("image/") ? cb(null, true) : cb(new Error("Only image files are allowed!"), false),
  limits: { fileSize: 10 * 1024 * 1024 },
});

const uploadMiddleware = upload.single("image");

/** Convert multer file → relative web path for DB */
const fileToRelative = (file) => file ? toRelativePath(file.path) : null;

/** Apply toRelativePath to article before sending – so old bad data is also fixed */
function formatArticle(a) {
  if (!a) return a;
  return {
    ...a,
    image: toRelativePath(a.image),
    website_images: (a.website_images || []).map(toRelativePath),
  };
}

const MAGAZIN_DEPOT_SQL =
  "(LOWER(depot.nom) LIKE '%magaz%' OR LOWER(depot.nom) LIKE '%magasin%')";

/** Quantité stock_depot pour dépôts dont le nom contient magazin/magasin */
async function getMagazinQteByArticleIds(articleIds) {
  if (!articleIds.length) return {};
  const stockRepo = AppDataSource.getRepository(StockDepot);
  const rows = await stockRepo
    .createQueryBuilder("sd")
    .innerJoin("sd.depot", "depot")
    .select("sd.article_id", "article_id")
    .addSelect("COALESCE(SUM(sd.qte), 0)", "qte_magazin")
    .where("sd.article_id IN (:...ids)", { ids: articleIds })
    .andWhere(MAGAZIN_DEPOT_SQL)
    .groupBy("sd.article_id")
    .getRawMany();

  const map = {};
  for (const r of rows) {
    map[parseInt(r.article_id, 10)] = parseInt(r.qte_magazin, 10) || 0;
  }
  return map;
}

/** Stock par dépôt pour un article (tous les dépôts, 0 si pas de ligne stock_depot) */
async function getStocksParDepotForArticle(articleId) {
  const depotRepo = AppDataSource.getRepository(Depot);
  const stockRepo = AppDataSource.getRepository(StockDepot);
  const [depots, stocks] = await Promise.all([
    depotRepo.find({ order: { nom: "ASC" } }),
    stockRepo.find({ where: { article_id: articleId } }),
  ]);
  const byDepotId = Object.fromEntries(stocks.map((s) => [s.depot_id, s.qte]));
  return depots.map((d) => ({
    depot_id: d.id,
    depot_nom: d.nom,
    qte: parseInt(byDepotId[d.id], 10) || 0,
  }));
}

exports.createArticle = async (req, res) => {
  uploadMiddleware(req, res, async function (err) {
    if (err) {
      return res.status(400).json({ message: err.message });
    }

    try {
      console.log("=== REQUEST BODY ===", req.body);

      const fournisseurRepo = AppDataSource.getRepository(Fournisseur);
      const categorieRepo = AppDataSource.getRepository(Categorie);
      const articleRepo = AppDataSource.getRepository(Article);

      // CHECK IF REFERENCE ALREADY EXISTS — among active articles only: a deactivated
      // article (kept because documents use it) must not block its reference
      const existingArticle = await articleRepo.findOne({
        where: { reference: req.body.reference, active: true }
      });

      if (existingArticle) {
        // Delete uploaded file if it exists
        if (req.file && fs.existsSync(req.file.path)) {
          fs.unlinkSync(req.file.path);
        }
        return res.status(400).json({
          message: `La référence "${req.body.reference}" existe déjà. Veuillez utiliser une référence unique.`
        });
      }

      let fournisseur = null;
      let categorie = null;

      // Load fournisseur if provided
      if (req.body.fournisseur_id) {
        fournisseur = await fournisseurRepo.findOneBy({
          id: parseInt(req.body.fournisseur_id),
        });
      }

      // Load categorie if provided
      if (req.body.categorie_id) {
        categorie = await categorieRepo.findOneBy({
          id: parseInt(req.body.categorie_id),
        });
      }

      // Handle sousCategorie if provided
      let sousCategorie = null;
      if (req.body.sous_categorie_id) {
        sousCategorie = await categorieRepo.findOneBy({
          id: parseInt(req.body.sous_categorie_id),
        });
      }

      // GET THE NEXT AVAILABLE ID
      const maxIdResult = await AppDataSource.query(
        "SELECT COALESCE(MAX(id), 0) + 1 as next_id FROM articles"
      );
      const nextId = parseInt(maxIdResult[0].next_id);

      console.log(`📌 Next available ID: ${nextId}`);

      // Generate PROPER 13-digit EAN-13 barcode
      let codeBarre = null;
      if (nextId) {
        const countryCode = "330";
        const productNumber = nextId.toString().padStart(9, "0");
        const baseNumber = countryCode + productNumber;

        let sum = 0;
        for (let i = 0; i < baseNumber.length; i++) {
          const digit = parseInt(baseNumber.charAt(i));
          const positionFromRight = baseNumber.length - i;
          const multiplier = positionFromRight % 2 === 0 ? 3 : 1;
          sum += digit * multiplier;
        }

        const checksum = (10 - (sum % 10)) % 10;
        codeBarre = baseNumber + checksum.toString();

        console.log(`✅ Generated 13-digit EAN-13: ${codeBarre}`);
      }

      const article = articleRepo.create({
        id: nextId,
        reference: req.body.reference || "",
        designation: req.body.designation || "",
        nom: req.body.nom || req.body.designation || req.body.reference || "",
        qte: parseInt(req.body.qte) || 0,
        qte_virtual: parseInt(req.body.qte) || 0,
        pua_ht: parseFloat(req.body.pua_ht) || 0,
        puv_ht: parseFloat(req.body.puv_ht) || 0,
        pua_ttc: parseFloat(req.body.pua_ttc) || 0,
        puv_ttc: parseFloat(req.body.puv_ttc) || 0,
        tva: parseInt(req.body.tva) || 0,
        taux_fodec:
          req.body.taux_fodec === "true" || req.body.taux_fodec === true,
        type: req.body.type || "Non Consigné",
        code_barre: codeBarre,
        code_barres: codeBarre ? [codeBarre] : [],
        fournisseur,
        categorie,
        sousCategorie,
        image: fileToRelative(req.file),
      });

      const savedArticle = await articleRepo.save(article);
      console.log("✅ Article saved with ID:", savedArticle.id);

      res.status(201).json(formatArticle(savedArticle));
    } catch (error) {
      console.error("❌ Error creating article:", error);
      if (req.file && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      res.status(500).json({ message: error.message });
    }
  });
};



exports.getAllArticles = async (req, res) => {
  try {
    const depotId = req.query.depot_id;
    const articleRepo = AppDataSource.getRepository(Article);

    let articles;
    if (depotId) {
      const { entities, raw } = await articleRepo.createQueryBuilder("article")
        .leftJoinAndSelect("article.categorie", "categorie")
        .leftJoinAndSelect("article.fournisseur", "fournisseur")
        .leftJoinAndSelect("article.sousCategorie", "sousCategorie")
        .leftJoin("article.stocks", "stock", "stock.depot_id = :depotId", { depotId: parseInt(depotId) })
        .addSelect("stock.qte", "article_qte_depot")
        .getRawAndEntities();

      // Override qte with depot stock
      articles = entities.map((a, index) => {
        a.qte = parseInt(raw[index].article_qte_depot) || 0;
        return a;
      });
    } else {
      articles = await articleRepo.find({
        relations: ["categorie", "fournisseur", "sousCategorie"],
      });
    }

    res.json(articles.map(formatArticle));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getArticleById = async (req, res) => {
  try {
    const article = await AppDataSource.getRepository(Article).findOne({
      where: { id: parseInt(req.params.id) },
      relations: ["categorie", "fournisseur", "sousCategorie"],
    });

    if (!article) {
      return res.status(404).json({ message: "Article not found" });
    }

    const stocks_par_depot = await getStocksParDepotForArticle(article.id);
    const magazinMap = await getMagazinQteByArticleIds([article.id]);
    const formatted = formatArticle(article);
    formatted.stocks_par_depot = stocks_par_depot;
    formatted.qte_magazin = magazinMap[article.id] ?? 0;

    res.json(formatted);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.updateArticle = async (req, res) => {
  uploadMiddleware(req, res, async function (err) {
    if (err) {
      return res.status(400).json({ message: err.message });
    }

    try {
      const articleRepository = AppDataSource.getRepository(Article);
      const fournisseurRepository = AppDataSource.getRepository(Fournisseur);
      const categorieRepository = AppDataSource.getRepository(Categorie);

      const article = await articleRepository.findOne({
        where: { id: parseInt(req.params.id) },
        relations: ["categorie", "fournisseur", "sousCategorie"],
      });

      if (!article) {
        if (req.file && fs.existsSync(req.file.path)) {
          fs.unlinkSync(req.file.path);
        }
        return res.status(404).json({ message: "Article not found" });
      }

      console.log("=== UPDATE REQUEST BODY ===", req.body);
      console.log("=== UPDATE REQUEST FILE ===", req.file);

      const {
        reference,
        designation,
        pua_ttc,
        puv_ttc,
        pua_ht,
        puv_ht,
        tva,
        taux_fodec,
        type,
        qte,
        nom,
        fournisseur_id,
        categorie_id,
        sous_categorie_id,
      } = req.body;

      // CHECK IF REFERENCE ALREADY EXISTS (and it's not the current article)
      if (reference && reference !== article.reference) {
        // Active articles only — a deactivated article must not block its reference
        const existingArticle = await articleRepository.findOne({
          where: { reference: reference, active: true }
        });

        if (existingArticle) {
          if (req.file && fs.existsSync(req.file.path)) {
            fs.unlinkSync(req.file.path);
          }
          return res.status(400).json({
            message: `La référence "${reference}" existe déjà. Veuillez utiliser une référence unique.`
          });
        }
      }

      const oldImagePath = article.image;

      if (fournisseur_id) {
        const fournisseur = await fournisseurRepository.findOneBy({
          id: parseInt(fournisseur_id),
        });
        if (!fournisseur) {
          if (req.file && fs.existsSync(req.file.path)) {
            fs.unlinkSync(req.file.path);
          }
          return res.status(400).json({ message: "Invalid fournisseur_id" });
        }
        article.fournisseur = fournisseur;
      }

      if (categorie_id) {
        const categorie = await categorieRepository.findOneBy({
          id: parseInt(categorie_id),
        });
        if (!categorie) {
          if (req.file && fs.existsSync(req.file.path)) {
            fs.unlinkSync(req.file.path);
          }
          return res.status(400).json({ message: "Invalid categorie_id" });
        }
        article.categorie = categorie;
      }

      if (sous_categorie_id) {
        const sousCategorie = await categorieRepository.findOneBy({
          id: parseInt(sous_categorie_id),
        });
        article.sousCategorie = sousCategorie;
      } else {
        article.sousCategorie = null;
      }

      article.reference = reference ?? article.reference;
      article.designation = designation ?? article.designation;
      article.pua_ttc = pua_ttc ? parseFloat(pua_ttc) : article.pua_ttc;
      article.puv_ttc = puv_ttc ? parseFloat(puv_ttc) : article.puv_ttc;
      article.pua_ht = pua_ht ? parseFloat(pua_ht) : article.pua_ht;
      article.puv_ht = puv_ht ? parseFloat(puv_ht) : article.puv_ht;
      article.tva = tva ? parseInt(tva) : article.tva;
      article.taux_fodec = taux_fodec
        ? taux_fodec === "true" || taux_fodec === true
        : article.taux_fodec;
      article.type = type ?? article.type;
      article.qte = qte ? parseInt(qte) : article.qte;
      article.nom = nom ?? article.nom;

      if (req.file) {
        const newRelative = fileToRelative(req.file);
        // Delete old physical file if it exists
        if (oldImagePath) {
          const oldAbs = path.join(UPLOAD_ROOT, "..", toRelativePath(oldImagePath));
          if (fs.existsSync(oldAbs)) fs.unlinkSync(oldAbs);
        }
        article.image = newRelative;
      }

      const result = await articleRepository.save(article);
      res.json(formatArticle(result));
    } catch (error) {
      if (req.file && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      res.status(400).json({ message: error.message });
    }
  });
};

exports.deleteArticle = async (req, res) => {
  try {
    const articleRepository = AppDataSource.getRepository(Article);
    const articleId = req.params.id;

    // First, check if the article exists
    const article = await articleRepository.findOne({
      where: { id: articleId }
    });

    if (!article) {
      return res.status(404).json({ message: "Article not found" });
    }

    // Try to delete the article
    try {
      const result = await articleRepository.delete(articleId);

      if (result.affected === 0) {
        return res.status(404).json({ message: "Article not found" });
      }

      // Successfully deleted
      return res.status(204).send();

    } catch (deleteError) {
      // If delete fails (likely due to foreign key constraints - article used in facture/bon commande)
      // Deactivate the article instead
      await articleRepository.update(articleId, {
        active: false
      });

      return res.status(200).json({
        message: "Article cannot be deleted as it's used in invoices or purchase orders. It has been deactivated instead.",
        deactivated: true
      });
    }

  } catch (error) {
    console.error('Error processing article:', error);
    res.status(500).json({ message: error.message });
  }
};





exports.updateArticleWebsiteSettings = async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body || {};

    const articleRepo = AppDataSource.getRepository(Article);

    const article = await articleRepo.findOne({
      where: { id: parseInt(id) },
    });

    if (!article) {
      return res.status(404).json({ message: "Article not found" });
    }

    // Only the fields actually sent are changed. The ERP sends
    // `website_description`; this used to read `Description`, so the
    // description was never saved. `Description` is still accepted.
    const flag = (v) => v === true || v === "true";
    if (body.on_website !== undefined) article.on_website = flag(body.on_website);
    if (body.is_offre !== undefined) article.is_offre = flag(body.is_offre);
    if (body.is_top_seller !== undefined) article.is_top_seller = flag(body.is_top_seller);
    if (body.is_new_arrival !== undefined) article.is_new_arrival = flag(body.is_new_arrival);

    const description =
      body.website_description !== undefined ? body.website_description : body.Description;
    if (description !== undefined) {
      article.website_description =
        description === null ? null : String(description).trim() || null;
    }

    const updatedArticle = await articleRepo.save(article);

    res.json(formatArticle(updatedArticle));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Deletes an uploaded image file unless another article still points at it.
 * Matching on the file name covers rows that stored an absolute path.
 */
async function unlinkIfUnused(relPath, articleId) {
  const rel = toRelativePath(relPath);
  if (!rel) return;
  const name = path.basename(rel);
  const [{ count }] = await AppDataSource.query(
    "SELECT COUNT(*)::int AS count FROM articles WHERE id <> $1 AND (image LIKE $2 OR website_images LIKE $2)",
    [articleId, `%${name}%`]
  );
  if (count > 0) return;
  const abs = path.join(UPLOAD_ROOT, "..", rel);
  if (fs.existsSync(abs)) fs.unlinkSync(abs);
}

/**
 * POST /articles/:id/main-image (multipart, field "image")
 * Sets a new main image. The previous main image is not deleted: it moves
 * to the front of the other images, where it can be removed or chosen again.
 */
exports.uploadMainImage = async (req, res) => {
  uploadMiddleware(req, res, async function (err) {
    if (err) {
      return res.status(400).json({ message: err.message });
    }
    try {
      if (!req.file) {
        return res.status(400).json({ message: "Aucune image reçue" });
      }
      const articleRepo = AppDataSource.getRepository(Article);
      const article = await articleRepo.findOne({ where: { id: parseInt(req.params.id) } });
      if (!article) {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(404).json({ message: "Article not found" });
      }

      const others = (article.website_images || []).map(toRelativePath).filter(Boolean);
      const oldMain = toRelativePath(article.image);
      article.image = fileToRelative(req.file);
      article.website_images = oldMain ? [oldMain, ...others] : others;

      const saved = await articleRepo.save(article);
      res.json({ message: "Image principale mise à jour", article: formatArticle(saved) });
    } catch (error) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      res.status(500).json({ message: error.message });
    }
  });
};

/**
 * PUT /articles/:id/main-image  { index }
 * Makes website_images[index] the main image. The current main image (if
 * any) takes its place among the other images, so nothing is lost.
 */
exports.setMainImage = async (req, res) => {
  try {
    const index = parseInt(req.body && req.body.index, 10);
    const articleRepo = AppDataSource.getRepository(Article);
    const article = await articleRepo.findOne({ where: { id: parseInt(req.params.id) } });
    if (!article) {
      return res.status(404).json({ message: "Article not found" });
    }

    const others = (article.website_images || []).map(toRelativePath).filter(Boolean);
    if (isNaN(index) || index < 0 || index >= others.length) {
      return res.status(400).json({ message: "Invalid image index" });
    }

    const chosen = others[index];
    const oldMain = toRelativePath(article.image);
    if (oldMain) others[index] = oldMain;
    else others.splice(index, 1);

    article.image = chosen;
    article.website_images = others;

    const saved = await articleRepo.save(article);
    res.json({ message: "Image principale choisie", article: formatArticle(saved) });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * DELETE /articles/:id/main-image
 * Removes the main image. When other images exist, the first one becomes
 * the main image so the product never loses its cover picture.
 */
exports.removeMainImage = async (req, res) => {
  try {
    const articleRepo = AppDataSource.getRepository(Article);
    const article = await articleRepo.findOne({ where: { id: parseInt(req.params.id) } });
    if (!article) {
      return res.status(404).json({ message: "Article not found" });
    }

    const oldMain = article.image;
    const others = (article.website_images || []).map(toRelativePath).filter(Boolean);
    article.image = others.length ? others.shift() : null;
    article.website_images = others;

    const saved = await articleRepo.save(article);
    if (oldMain) await unlinkIfUnused(oldMain, article.id);

    res.json({ message: "Image principale supprimée", article: formatArticle(saved) });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Configure multer for website images (multiple files)
const websiteStorage = multer.diskStorage({
  destination: function (req, file, cb) {
    const uploadDir = path.join(__dirname, "..", "uploads", "website-images");
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, "website-" + uniqueSuffix + path.extname(file.originalname));
  },
});

const uploadWebsiteImages = multer({
  storage: websiteStorage,
  fileFilter: function (req, file, cb) {
    if (file.mimetype.startsWith("image/")) {
      cb(null, true);
    } else {
      cb(new Error("Only image files are allowed!"), false);
    }
  },
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB
  },
});

const uploadWebsiteMiddleware = uploadWebsiteImages.array("images", 10);

exports.uploadWebsiteImages = async (req, res) => {
  // Use the upload middleware
  uploadWebsiteMiddleware(req, res, async function (err) {
    if (err) {
      return res.status(400).json({ message: err.message });
    }

    try {
      const { id } = req.params;

      if (!req.files || req.files.length === 0) {
        return res.status(400).json({ message: "No images uploaded" });
      }

      const articleRepo = AppDataSource.getRepository(Article);
      const article = await articleRepo.findOne({
        where: { id: parseInt(id) },
      });

      if (!article) {
        // Delete uploaded files if article not found
        req.files.forEach((file) => {
          if (fs.existsSync(file.path)) {
            fs.unlinkSync(file.path);
          }
        });
        return res.status(404).json({ message: "Article not found" });
      }

      // Store relative paths in DB
      const newRelatives = req.files.map((file) => fileToRelative(file));

      // Add new images to existing ones (always store relative)
      const currentImages = (article.website_images || []).map(toRelativePath);
      article.website_images = [...currentImages, ...newRelatives];
      article.updated_at = new Date();

      const updatedArticle = await articleRepo.save(article);

      res.json({
        message: "Images uploaded successfully",
        images: newRelatives,
        article: formatArticle(updatedArticle),
      });
    } catch (error) {
      // Clean up uploaded files on error
      if (req.files) {
        req.files.forEach((file) => {
          if (fs.existsSync(file.path)) {
            fs.unlinkSync(file.path);
          }
        });
      }
      res.status(500).json({ message: error.message });
    }
  });
};

exports.removeWebsiteImage = async (req, res) => {
  try {
    const { id, imageIndex } = req.params;
    const index = parseInt(imageIndex);

    const articleRepo = AppDataSource.getRepository(Article);
    const article = await articleRepo.findOne({ where: { id: parseInt(id) } });

    if (!article) {
      return res.status(404).json({ message: "Article not found" });
    }

    const currentImages = article.website_images || [];

    if (index < 0 || index >= currentImages.length) {
      return res.status(400).json({ message: "Invalid image index" });
    }

    // Remove image from array
    const imageToRemove = currentImages[index];
    const updatedImages = currentImages.filter((_, i) => i !== index);

    // Always store relative paths
    article.website_images = updatedImages.map(toRelativePath);
    article.updated_at = new Date();

    const updatedArticle = await articleRepo.save(article);

    // Delete physical file (kept if another article still uses it)
    await unlinkIfUnused(imageToRemove, article.id);


    res.json({
      message: "Image removed successfully",
      article: formatArticle(updatedArticle),
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};


exports.searchArticles = async (req, res) => {
  try {
    // --- Read body parameters ---
    const q = typeof req.body.q === "string" ? req.body.q.trim() : "";
    const reference =
      typeof req.body.reference === "string" ? req.body.reference.trim() : "";

    // --- Optional pagination (safe defaults) ---
    let pageNumber = parseInt(req.body.page, 10);
    let limitNumber = parseInt(req.body.limit, 10);

    if (isNaN(pageNumber) || pageNumber < 1) pageNumber = 1;
    if (isNaN(limitNumber) || limitNumber < 1) limitNumber = 50;

    // The shop loads its whole catalogue in one call (limit 1000); with the
    // old cap of 100 every website article past the 100th was missing there.
    const websiteOnly = req.body.onWebsite === true || req.body.onWebsite === "true";
    limitNumber = Math.min(limitNumber, websiteOnly ? 1000 : 100);
    const offset = (pageNumber - 1) * limitNumber;


    const repo = AppDataSource.getRepository(Article);

    const depotId = req.body.depot_id;

    // --- Build query ---
    // Using leftJoinAndSelect to include full objects for categorie, fournisseur, etc.
    // This is an ADDITION to the previous version which only selected specific fields.
    const qb = repo.createQueryBuilder("article")
      .leftJoinAndSelect("article.categorie", "categorie")
      .leftJoinAndSelect("article.fournisseur", "fournisseur")
      .leftJoinAndSelect("article.sousCategorie", "sousCategorie");

    // Handle depot-specific stock if depot_id is provided
    if (depotId) {
      qb.leftJoin("article.stocks", "stock", "stock.depot_id = :depotId", { depotId: parseInt(depotId) })
        .addSelect("stock.qte", "article_qte_depot");
    }

    // Always filter active articles first
    qb.where("article.active = :active", { active: true });

    // Website specific filters - NEW
    if (req.body.onWebsite !== undefined) {
      qb.andWhere("article.on_website = :onWebsite", { onWebsite: req.body.onWebsite === true || req.body.onWebsite === "true" });
    }
    if (req.body.isOffre !== undefined) {
      qb.andWhere("article.is_offre = :isOffre", { isOffre: req.body.isOffre === true || req.body.isOffre === "true" });
    }
    if (req.body.isTopSeller !== undefined) {
      qb.andWhere("article.is_top_seller = :isTopSeller", { isTopSeller: req.body.isTopSeller === true || req.body.isTopSeller === "true" });
    }
    if (req.body.isNewArrival !== undefined) {
      qb.andWhere("article.is_new_arrival = :isNewArrival", { isNewArrival: req.body.isNewArrival === true || req.body.isNewArrival === "true" });
    }

    // Add type filter (Consigné/Non Consigné) - NEW
    if (req.body.type && req.body.type !== "All") {
      qb.andWhere("article.type = :type", { type: req.body.type });
    }

    // Add date range filter - NEW
    if (req.body.startDate && req.body.endDate) {
      qb.andWhere("article.createdAt BETWEEN :start AND :end", {
        start: req.body.startDate,
        end: req.body.endDate
      });
    } else if (req.body.startDate) {
      qb.andWhere("article.createdAt >= :start", { start: req.body.startDate });
    } else if (req.body.endDate) {
      qb.andWhere("article.createdAt <= :end", { end: req.body.endDate });
    }

    if (reference !== "") {
      qb.andWhere("article.reference ILIKE :reference", {
        reference: `%${reference}%`,
      });
    }

    // Enhanced search condition (Designation, Nom, Category, Supplier)
    if (q !== "") {
      qb.andWhere(
        "(article.reference ILIKE :term OR article.designation ILIKE :term OR article.nom ILIKE :term OR categorie.nom ILIKE :term OR sousCategorie.nom ILIKE :term OR fournisseur.raison_sociale ILIKE :term)",
        { term: `%${q}%` }
      );
    }

    // --- Get total matching count ---
    const total = await qb.clone().getCount();

    // --- Apply sorting and pagination ---
    // Default to Designation ASC (old behavior) unless otherwise specified
    const sortBy = req.body.sortBy || "article.designation";
    const sortOrder = req.body.sortOrder || "ASC";

    // When a term is typed, rank by relevance first so every screen (article
    // list, facture, devis, commande, BL...) shows the same best matches at
    // the top: exact reference, reference prefix, reference contains, then
    // designation prefix/contains, then the other fields. The requested sort
    // only breaks ties inside a rank. Without this, a short dropdown (limit
    // 10, sorted by designation) buries "COUPE" behind "AMPOULE ... COUPE ...".
    const rankTerm = reference || q;
    if (rankTerm !== "") {
      qb.orderBy(
        `CASE
          WHEN LOWER(article.reference) = LOWER(:rankExact) THEN 0
          WHEN article.reference ILIKE :rankPrefix THEN 1
          WHEN article.reference ILIKE :rankContains THEN 2
          WHEN article.designation ILIKE :rankPrefix THEN 3
          WHEN article.designation ILIKE :rankContains THEN 4
          ELSE 5
        END`,
        "ASC"
      )
        .addOrderBy(sortBy, sortOrder)
        .setParameters({
          rankExact: rankTerm,
          rankPrefix: `${rankTerm}%`,
          rankContains: `%${rankTerm}%`,
        });
    } else {
      qb.orderBy(sortBy, sortOrder);
    }

    const { entities, raw } = await qb
      .offset(offset)
      .limit(limitNumber)
      .getRawAndEntities();

    const articleIds = entities.map((a) => a.id);
    const magazinQteMap = depotId ? {} : await getMagazinQteByArticleIds(articleIds);

    res.json({
      articles: entities.map((a, index) => {
        const formatted = formatArticle(a);
        // If depot_id was provided, overwrite 'qte' with depot-specific quantity
        if (depotId && raw[index] && raw[index].article_qte_depot !== undefined) {
          formatted.qte = parseInt(raw[index].article_qte_depot) || 0;
        } else if (!depotId) {
          formatted.qte_magazin = magazinQteMap[a.id] ?? 0;
        }
        return formatted;
      }),
      total,
      page: pageNumber,
      limit: limitNumber,
      totalPages: Math.ceil(total / limitNumber)
    });

  } catch (error) {
    console.error("SEARCH ERROR:", error);
    res.status(500).json({ message: error.message });
  }
};

