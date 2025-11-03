require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
const API_KEY = process.env.API_KEY;
const CACHE_DIR = path.join(__dirname, 'translation-cache');

// Middleware
app.use(cors());
app.use(express.json());

// Validate environment variables on startup
if (!GOOGLE_API_KEY) {
  console.error('❌ Error: GOOGLE_API_KEY is not set in environment variables');
  process.exit(1);
}

if (!API_KEY) {
  console.error('❌ Error: API_KEY is not set in environment variables');
  process.exit(1);
}

// Google Translate API endpoint
const GOOGLE_TRANSLATE_API_URL = 'https://translation.googleapis.com/language/translate/v2';

// Initialize cache directory
async function initializeCache() {
  try {
    await fs.mkdir(CACHE_DIR, { recursive: true });
    console.log('✓ Translation cache directory initialized');
  } catch (error) {
    console.error('Error creating cache directory:', error);
  }
}

initializeCache();

/**
 * Middleware to validate API key
 */
function validateApiKey(req, res, next) {
  const providedApiKey = req.headers['x-api-key'];

  if (!providedApiKey) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized',
      message: 'API key is required. Please provide X-API-Key header.'
    });
  }

  if (providedApiKey !== API_KEY) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized',
      message: 'Invalid API key.'
    });
  }

  next();
}

/**
 * Fetches supported languages from Google Translate API
 */
async function fetchSupportedLanguages() {
  try {
    const url = `${GOOGLE_TRANSLATE_API_URL}/languages?key=${GOOGLE_API_KEY}`;
    const response = await fetch(url);
    
    if (!response.ok) {
      throw new Error(`Google API error: ${response.statusText}`);
    }
    
    const data = await response.json();
    return data.data.languages;
  } catch (error) {
    console.error('Error fetching languages:', error);
    throw error;
  }
}

/**
 * Translates text using Google Translate API
 */
async function translateText(text, targetLang, sourceLang) {
  try {
    const url = `${GOOGLE_TRANSLATE_API_URL}?key=${GOOGLE_API_KEY}`;
    
    const body = {
      q: text,
      target: targetLang
    };
    
    if (sourceLang && sourceLang !== 'auto') {
      body.source = sourceLang;
    }
    
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body)
    });
    
    if (!response.ok) {
      const errorData = await response.json();
      throw new Error(errorData.error?.message || 'Translation failed');
    }
    
    const data = await response.json();
    return data.data.translations[0];
  } catch (error) {
    console.error('Translation error:', error);
    throw error;
  }
}

/**
 * Generate hash from strings object for caching
 */
function generateHash(strings) {
  const content = JSON.stringify(strings);
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * Get cache file path for a specific hash and language
 */
function getCacheFilePath(hash, language) {
  return path.join(CACHE_DIR, `${hash}_${language}.json`);
}

/**
 * Check if translation exists in cache
 */
async function getCachedTranslation(hash, language) {
  try {
    const cacheFile = getCacheFilePath(hash, language);
    const data = await fs.readFile(cacheFile, 'utf-8');
    return JSON.parse(data);
  } catch (error) {
    return null;
  }
}

/**
 * Save translation to cache
 */
async function saveCachedTranslation(hash, language, translations) {
  try {
    const cacheFile = getCacheFilePath(hash, language);
    await fs.writeFile(cacheFile, JSON.stringify(translations, null, 2));
  } catch (error) {
    console.error('Error saving cache:', error);
  }
}

/**
 * Flatten nested JSON structure to extract all string values
 * Returns: { flatStrings: {path: value}, paths: [path] }
 */
function flattenJSON(obj, prefix = '') {
  const flatStrings = {};
  const paths = [];
  
  function flatten(current, currentPath) {
    if (typeof current === 'string') {
      flatStrings[currentPath] = current;
      paths.push(currentPath);
    } else if (typeof current === 'object' && current !== null && !Array.isArray(current)) {
      for (const [key, value] of Object.entries(current)) {
        const newPath = currentPath ? `${currentPath}.${key}` : key;
        flatten(value, newPath);
      }
    } else if (Array.isArray(current)) {
      current.forEach((item, index) => {
        const newPath = `${currentPath}[${index}]`;
        flatten(item, newPath);
      });
    }
  }
  
  flatten(obj, prefix);
  return { flatStrings, paths };
}

/**
 * Reconstruct nested JSON structure from flat translated strings
 */
function reconstructJSON(flatStrings) {
  const result = {};
  
  for (const [path, value] of Object.entries(flatStrings)) {
    const parts = path.split('.');
    let current = result;
    
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      const arrayMatch = part.match(/^(.+)\[(\d+)\]$/);
      
      if (arrayMatch) {
        const [, key, index] = arrayMatch;
        if (!current[key]) current[key] = [];
        if (!current[key][index]) current[key][index] = {};
        current = current[key][index];
      } else {
        if (!current[part]) current[part] = {};
        current = current[part];
      }
    }
    
    const lastPart = parts[parts.length - 1];
    const arrayMatch = lastPart.match(/^(.+)\[(\d+)\]$/);
    
    if (arrayMatch) {
      const [, key, index] = arrayMatch;
      if (!current[key]) current[key] = [];
      current[key][index] = value;
    } else {
      current[lastPart] = value;
    }
  }
  
  return result;
}

/**
 * Translate batch of strings to a target language (supports nested JSON)
 */
async function translateBatch(strings, targetLang, sourceLang) {
  // Flatten nested JSON structure
  const { flatStrings, paths } = flattenJSON(strings);
  const texts = Object.values(flatStrings);
  
  // If no strings to translate, return empty object
  if (texts.length === 0) {
    return {};
  }
  
  try {
    const url = `${GOOGLE_TRANSLATE_API_URL}?key=${GOOGLE_API_KEY}`;
    
    const body = {
      q: texts,
      target: targetLang,
      format: 'text'
    };
    
    if (sourceLang && sourceLang !== 'auto') {
      body.source = sourceLang;
    }
    
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body)
    });
    
    if (!response.ok) {
      const errorData = await response.json();
      throw new Error(errorData.error?.message || 'Translation failed');
    }
    
    const data = await response.json();
    const translations = data.data.translations;
    
    // Map translations back to paths
    const translatedFlat = {};
    paths.forEach((path, index) => {
      translatedFlat[path] = translations[index].translatedText;
    });
    
    // Reconstruct nested structure
    const result = reconstructJSON(translatedFlat);
    
    return result;
  } catch (error) {
    console.error(`Translation error for ${targetLang}:`, error);
    throw error;
  }
}

/**
 * Translate to multiple languages in parallel
 */
async function translateToMultipleLanguages(strings, targetLangs, sourceLang) {
  const translations = {};
  const errors = [];
  
  const promises = targetLangs.map(async (lang) => {
    try {
      const translated = await translateBatch(strings, lang, sourceLang);
      translations[lang] = translated;
    } catch (error) {
      errors.push({ language: lang, error: error.message });
    }
  });
  
  await Promise.all(promises);
  
  return { translations, errors };
}

// Health check (public endpoint)
app.get('/', (req, res) => {
  res.json({ 
    status: 'Translation API is running',
    message: 'Use /api/languages or /api/translate endpoints with X-API-Key header'
  });
});

// Get available languages (protected endpoint)
app.get('/api/languages', validateApiKey, async (req, res) => {
  try {
    const languages = await fetchSupportedLanguages();
    
    res.json({
      success: true,
      languages: languages,
      count: languages.length
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: 'Failed to fetch supported languages',
      message: error.message
    });
  }
});

// Translation endpoint (protected endpoint)
app.post('/api/translate', validateApiKey, async (req, res) => {
  const { text, targetLang, sourceLang = 'auto' } = req.body;

  // Validate input
  if (!text || !targetLang) {
    return res.status(400).json({
      success: false,
      error: 'Missing required fields: text, targetLang'
    });
  }

  try {
    const translation = await translateText(text, targetLang, sourceLang);

    res.json({
      success: true,
      originalText: text,
      translatedText: translation.translatedText,
      detectedSourceLang: translation.detectedSourceLanguage || sourceLang,
      targetLang: targetLang
    });

  } catch (error) {
    console.error('Translation error:', error);
    res.status(500).json({
      success: false,
      error: 'Translation failed',
      message: error.message
    });
  }
});

// Batch translation endpoint with caching (protected endpoint)
app.post('/api/translate/batch', validateApiKey, async (req, res) => {
  const { strings, targetLangs, sourceLang = 'en', useCache = true } = req.body;

  // Validate input
  if (!strings || typeof strings !== 'object' || Object.keys(strings).length === 0) {
    return res.status(400).json({
      success: false,
      error: 'Missing or invalid "strings" field. Expected object with key-value pairs.'
    });
  }

  if (!targetLangs || !Array.isArray(targetLangs) || targetLangs.length === 0) {
    return res.status(400).json({
      success: false,
      error: 'Missing or invalid "targetLangs" field. Expected array of language codes.'
    });
  }

  try {
    const hash = generateHash(strings);
    const results = {};
    const fromCache = [];
    const translated = [];
    const langsToTranslate = [];

    // Count total translatable strings (including nested)
    const { flatStrings } = flattenJSON(strings);
    const totalTranslatableStrings = Object.keys(flatStrings).length;

    console.log(`Processing batch translation request (hash: ${hash.substring(0, 8)}...)`);
    console.log(`Total keys: ${Object.keys(strings).length}, Translatable strings: ${totalTranslatableStrings}, Languages: ${targetLangs.length}`);

    // Check cache for each language
    for (const lang of targetLangs) {
      if (useCache) {
        const cached = await getCachedTranslation(hash, lang);
        if (cached) {
          results[lang] = cached;
          fromCache.push(lang);
          continue;
        }
      }
      langsToTranslate.push(lang);
    }

    console.log(`Cache hits: ${fromCache.length}, Need translation: ${langsToTranslate.length}`);

    // Translate missing languages
    if (langsToTranslate.length > 0) {
      const { translations, errors } = await translateToMultipleLanguages(
        strings,
        langsToTranslate,
        sourceLang
      );

      // Save to cache and add to results
      for (const [lang, translatedStrings] of Object.entries(translations)) {
        results[lang] = translatedStrings;
        translated.push(lang);
        if (useCache) {
          await saveCachedTranslation(hash, lang, translatedStrings);
        }
      }

      if (errors.length > 0) {
        console.error('Translation errors:', errors);
      }
    }

    const estimatedChars = JSON.stringify(strings).length * langsToTranslate.length;

    res.json({
      success: true,
      hash: hash,
      sourceLang: sourceLang,
      totalKeys: Object.keys(strings).length,
      totalStrings: totalTranslatableStrings,
      translations: results,
      cacheStatus: {
        fromCache: fromCache,
        newlyTranslated: translated,
        cacheHitRate: `${((fromCache.length / targetLangs.length) * 100).toFixed(1)}%`
      },
      estimatedCharsTranslated: estimatedChars,
      message: `Translated ${totalTranslatableStrings} strings to ${targetLangs.length} languages`
    });

  } catch (error) {
    console.error('Batch translation error:', error);
    res.status(500).json({
      success: false,
      error: 'Batch translation failed',
      message: error.message
    });
  }
});

// Start server
app.listen(PORT, () => {
  console.log(`🚀 Google Translation API Server running at http://localhost:${PORT}`);
  console.log(`🔑 Google API Key: ${GOOGLE_API_KEY ? '✓' : '✗'}`);
  console.log(`🔐 Server API Key: ${API_KEY ? '✓' : '✗'}`);
  console.log(`📦 Cache Directory: ${CACHE_DIR}`);
  console.log(`\n⚠️  All API endpoints are protected with API key authentication`);
  console.log(`\n📚 Available Endpoints:`);
  console.log(`  GET  / - Health check (public)`);
  console.log(`  GET  /api/languages - Get supported languages`);
  console.log(`  POST /api/translate - Single text translation`);
  console.log(`  POST /api/translate/batch - Batch translation with caching (CI/CD)`);
  console.log(`\nExample usage:`);
  console.log(`  Batch translate: curl -X POST http://localhost:${PORT}/api/translate/batch \\`);
  console.log(`    -H "Content-Type: application/json" \\`);
  console.log(`    -H "X-API-Key: ${API_KEY}" \\`);
  console.log(`    -d '{"strings":{"key1":"Hello","key2":"World"},"targetLangs":["es","fr","de"]}'`);
});